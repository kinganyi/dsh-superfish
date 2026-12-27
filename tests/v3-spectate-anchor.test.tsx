// @vitest-environment jsdom
// w24-spectate-anchor：旁观黑框贴着被点击的会话行弹出（与官方 HoverCard compact 同策略）。
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SpectateRowButton } from '../src/client/spectate/RowAction.tsx';
import { SpectateManager } from '../src/client/spectate/manager.ts';
import { spectateAnchorPlacement, spectateWindowPlacement } from '../src/client/spectate/minimal-dark.ts';
import { SpectateOverlayHost } from '../src/client/spectate/SpectateWindows.tsx';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

interface RectLike {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

function overlapRatio(point: { left: number; top: number }, width: number, height: number, rect: RectLike): number {
  const ow = Math.min(point.left + width, rect.right) - Math.max(point.left, rect.left);
  const oh = Math.min(point.top + height, rect.bottom) - Math.max(point.top, rect.top);
  return ow > 0 && oh > 0 ? (ow * oh) / (width * height) : 0;
}

const MID_ROW = { left: 20, top: 300, right: 280, bottom: 332, width: 260, height: 32 };

describe('spectateAnchorPlacement：官方 HoverCard compact 同策略五级定位', () => {
  it('候选1 右侧顶对齐：中部行精确返回 { left: 288, top: 300 }', () => {
    expect(spectateAnchorPlacement(MID_ROW, 400, 360, 1500, 900)).toEqual({ left: 288, top: 300 });
  });

  it('候选2 右侧放不下 → 左侧顶对齐', () => {
    const out = spectateAnchorPlacement({ left: 1300, top: 100, right: 1480, bottom: 132 }, 400, 360, 1500, 900);
    expect(out).toEqual({ left: 892, top: 100 });
  });

  it('候选3 近底部行向上收拢：top + 360 <= 892 且仍贴右侧', () => {
    const out = spectateAnchorPlacement(
      { left: 20, top: 840, right: 280, bottom: 872, width: 260, height: 32 },
      400,
      360,
      1500,
      900,
    );
    expect(out.left).toBe(288);
    expect(out.top + 360).toBeLessThanOrEqual(892);
    expect(out.top).toBe(532);
  });

  it('候选4 下方贴行 / 候选5 上方贴行 / 最后兜底视口右下角', () => {
    expect(spectateAnchorPlacement({ left: 10, top: 100, right: 1490, bottom: 132 }, 400, 360, 1500, 900)).toEqual({
      left: 10,
      top: 140,
    });
    expect(spectateAnchorPlacement({ left: 10, top: 700, right: 1490, bottom: 732 }, 400, 360, 1500, 900)).toEqual({
      left: 10,
      top: 332,
    });
    expect(spectateAnchorPlacement({ left: 0, top: 0, right: 1500, bottom: 600 }, 400, 360, 1500, 900)).toEqual({
      left: 1092,
      top: 532,
    });
  });

  it('窄视口回退 x 不越界；全 0 anchor 回退旧 spectateWindowPlacement', () => {
    const out = spectateAnchorPlacement({ left: 10, top: 100, right: 200, bottom: 132 }, 400, 360, 420, 700);
    expect(out.left).toBeGreaterThanOrEqual(8);
    expect(out.left + 400).toBeLessThanOrEqual(420);
    expect(out.top).toBeGreaterThanOrEqual(8);

    const zero = { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
    expect(spectateAnchorPlacement(zero, 400, 360, 1500, 900)).toEqual(spectateWindowPlacement(0, 1500, 900));
  });

  it('avoidRects：首选右侧被占时避让，结果与其它黑窗重叠面积 < 20% 且不返回原首选位', () => {
    const normal = spectateAnchorPlacement(MID_ROW, 400, 360, 1500, 900);
    const blocker = { left: normal.left, top: normal.top, right: normal.left + 400, bottom: normal.top + 360 };
    const moved = spectateAnchorPlacement(MID_ROW, 400, 360, 1500, 900, [blocker]);
    expect(moved).not.toEqual(normal);
    expect(overlapRatio(moved, 400, 360, blocker)).toBeLessThan(0.2);
  });
});

describe('SpectateManager anchorRect 传递', () => {
  it('open(sessionId, title, { anchorRect }) 写入 state.anchorRect；两参旧调用兼容且无 anchorRect', () => {
    const manager = new SpectateManager();
    const anchor = { left: 20, top: 300, right: 280, bottom: 332, width: 260, height: 32 };
    expect(manager.open('s1', '标题', { anchorRect: anchor })).toBe(true);
    expect(manager.getWindow('s1')!.anchorRect).toEqual(anchor);

    expect(manager.open('s2', '旧调用')).toBe(true);
    expect(manager.getWindow('s2')!.anchorRect).toBeUndefined();
    manager.disposeAll();
  });

  it('noteRowHover 携带 anchorRect 后 open 无第三参也能写入 state.anchorRect（被动预览开窗路径）', () => {
    const manager = new SpectateManager();
    const anchor = { left: 20, top: 300, right: 280, bottom: 332, width: 260, height: 32 };
    manager.noteRowHover('s3', anchor);
    expect(manager.open('s3', '预览')).toBe(true);
    expect(manager.getWindow('s3')!.anchorRect).toEqual(anchor);
    manager.disposeAll();
  });
});

describe('RowAction：把会话行矩形（不是按钮矩形）传给 manager', () => {
  it('放在 role=treeitem 的行容器里点击：manager 窗口 anchorRect 等于行矩形', () => {
    const manager = new SpectateManager();
    render(
      <div role="treeitem" data-testid="row">
        <SpectateRowButton sessionId="s1" displayTitle="会话一" manager={manager} />
      </div>,
    );
    const row = screen.getByTestId('row');
    row.getBoundingClientRect = () =>
      ({ left: 20, top: 300, right: 280, bottom: 332, width: 260, height: 32, x: 20, y: 300, toJSON: () => ({}) }) as DOMRect;
    const button = screen.getByRole('button', { name: '旁观此会话' });
    button.getBoundingClientRect = () =>
      ({ left: 230, top: 305, right: 254, bottom: 329, width: 24, height: 24, x: 230, y: 305, toJSON: () => ({}) }) as DOMRect;

    fireEvent.click(button);
    expect(manager.getWindow('s1')!.anchorRect).toEqual({
      left: 20,
      top: 300,
      right: 280,
      bottom: 332,
      width: 260,
      height: 32,
    });
    manager.disposeAll();
  });

  it('onMouseEnter 调 noteRowHover 时也带行矩形', () => {
    const manager = new SpectateManager();
    const hoverSpy = vi.spyOn(manager, 'noteRowHover');
    render(
      <div role="treeitem" data-testid="row2">
        <SpectateRowButton sessionId="s2" displayTitle="会话二" manager={manager} />
      </div>,
    );
    const row = screen.getByTestId('row2');
    row.getBoundingClientRect = () =>
      ({ left: 30, top: 400, right: 290, bottom: 432, width: 260, height: 32, x: 30, y: 400, toJSON: () => ({}) }) as DOMRect;
    fireEvent.mouseEnter(screen.getByRole('button', { name: '旁观此会话' }));
    expect(hoverSpy).toHaveBeenCalledWith('s2', {
      left: 30,
      top: 400,
      right: 290,
      bottom: 432,
      width: 260,
      height: 32,
    });
    manager.disposeAll();
  });
});

describe('SpectateWindows 渲染：anchorRect 生效与旧固定回退', () => {
  it('有 anchorRect 时 data-spectate-anchor-mode=row 且 left/top 用锚点定位结果；无 anchor 仍 fixed 旧位置', async () => {
    const manager = new SpectateManager();
    render(<SpectateOverlayHost manager={manager} />);
    await act(async () => {
      manager.open('s1', '会话一', { anchorRect: MID_ROW });
    });
    const anchored = document.querySelector('[data-spectate-window="s1"]') as HTMLElement;
    expect(anchored.getAttribute('data-spectate-anchor-mode')).toBe('row');
    expect(anchored.style.left).toBe('288px');
    expect(anchored.style.top).toBe('300px');

    await act(async () => {
      manager.open('s2', '会话二');
    });
    const fixed = document.querySelector('[data-spectate-window="s2"]') as HTMLElement;
    const idx = manager.getSnapshot().windows.findIndex((w) => w.sessionId === 's2');
    const old = spectateWindowPlacement(idx, window.innerWidth, window.innerHeight);
    expect(fixed.getAttribute('data-spectate-anchor-mode')).toBe('fixed');
    expect(fixed.style.left).toBe(`${old.left}px`);
    expect(fixed.style.top).toBe(`${old.top}px`);
    manager.disposeAll();
  });

  it('全 0 anchorRect 回退旧固定位置（不贴左上角）', async () => {
    const manager = new SpectateManager();
    render(<SpectateOverlayHost manager={manager} />);
    await act(async () => {
      manager.open('s1', '会话一', { anchorRect: { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 } });
    });
    const win = document.querySelector('[data-spectate-window="s1"]') as HTMLElement;
    expect(win.style.left).toBe(`${spectateWindowPlacement(0, window.innerWidth, window.innerHeight).left}px`);
    expect(win.style.top).toBe(`${spectateWindowPlacement(0, window.innerWidth, window.innerHeight).top}px`);
    manager.disposeAll();
  });
});
