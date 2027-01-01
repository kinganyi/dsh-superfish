// @vitest-environment jsdom
/**
 * IN-2026-12-31-015 两域校准：
 * - 宿主原生嵌入项（会话行旁观按钮 + 悬浮气泡）跟随官方 Tooltip.module.css 与宿主 --dsw-* 令牌，不写死字号覆盖宿主变化；
 * - 按钮几何不变（24×24），鼠标/键盘触发与点击收起行为不变。
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SpectateRowButton, SPECTATE_TOOLTIP_CSS } from '../src/client/spectate/RowAction.tsx';

describe('SpectateRowButton official-style tooltip', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function makeManager() {
    return {
      subscribe: () => () => {},
      getSnapshot: () => ({ windows: [] }),
      noteRowHover: vi.fn(),
      noteRowLeave: vi.fn(),
      noteRowFocus: vi.fn(),
      noteRowBlur: vi.fn(),
      open: vi.fn(),
      close: vi.fn(),
    } as any;
  }

  it('has NO native title attribute; tooltip uses official bubble tokens/padding (no hardcoded font-size) and exact text 旁观会话', () => {
    const m = makeManager();
    const { container } = render(<SpectateRowButton sessionId="s1" manager={m} />);
    const btn = container.querySelector('[data-spectate-toggle="1"]') as HTMLButtonElement;
    // 官方行图标按钮几何保持 24×24。
    expect(btn.style.width).toBe('24px');
    expect(btn.style.height).toBe('24px');
    expect(btn.getAttribute('title')).toBeNull();
    expect(screen.queryByRole('tooltip')).toBeNull();

    fireEvent.mouseOver(btn);
    act(() => { vi.advanceTimersByTime(150); });
    const tip = screen.getByRole('tooltip');
    expect(tip.textContent).toBe('旁观会话');
    expect(tip.getAttribute('data-spectate-tooltip')).toBe('1');
    expect(tip.className).toContain('sf-spectate-tooltip');
    expect(tip.style.pointerEvents).toBe('none');
    expect(btn.contains(tip)).toBe(false);
    expect(document.body.contains(tip)).toBe(true);

    // 官方 Tooltip.module.css .bubble：padding 3px 7px、radius-sm、tooltip token、font 官方令牌、无阴影、无写死字号。
    const css = SPECTATE_TOOLTIP_CSS;
    expect(css).toContain('font:var(--dsw-font-xs-13)');
    expect(css).toContain('padding:3px 7px');
    expect(css).toContain('border-radius:var(--dsw-radius-sm)');
    expect(css).toContain('background:var(--dsw-alias-tooltip-bg)');
    expect(css).toContain('color:var(--dsw-alias-tooltip-label)');
    expect(css).toContain('pointer-events:none');
    expect(css).not.toContain('box-shadow');
    expect(css).not.toMatch(/font-size\s*:/);
    expect(css).not.toMatch(/fontSize\s*:/);
    expect(tip.style.fontSize).toBe('');

    // 宿主令牌改变时气泡复用同一官方令牌（非 13px/15px 字面量）。
    document.body.style.setProperty('--dsw-font-xs-13', '15px/22px sans-serif');
    expect(css).toContain('font:var(--dsw-font-xs-13)');
    document.body.style.removeProperty('--dsw-font-xs-13');

    fireEvent.mouseOut(btn);
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('clicking button immediately hides tooltip and still toggles open as before', () => {
    const m = makeManager();
    const { container } = render(<SpectateRowButton sessionId="s1" manager={m} />);
    const btn = container.querySelector('[data-spectate-toggle="1"]') as HTMLButtonElement;
    fireEvent.mouseOver(btn);
    act(() => { vi.advanceTimersByTime(150); });
    expect(screen.getByRole('tooltip')).toBeTruthy();
    fireEvent.click(btn);
    expect(m.open).toHaveBeenCalledTimes(1);
    expect(m.open.mock.calls[0][0]).toBe('s1');
    expect(m.open.mock.calls[0][1]).toBe('未命名会话');
    expect(screen.queryByRole('tooltip')).toBeNull();
  });
});
