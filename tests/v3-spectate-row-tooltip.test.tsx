// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SpectateRowButton } from '../src/client/spectate/RowAction.tsx';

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

  it('has NO native title attribute and shows official dark bubble with exact text 旁观会话 >=15px on hover', () => {
    const m = makeManager();
    const { container } = render(<SpectateRowButton sessionId="s1" manager={m} />);
    const btn = container.querySelector('[data-spectate-toggle="1"]') as HTMLButtonElement;
    expect(btn.getAttribute('title')).toBeNull();
    expect(screen.queryByRole('tooltip')).toBeNull();

    fireEvent.mouseOver(btn);
    act(() => { vi.advanceTimersByTime(150); });
    const tip = screen.getByRole('tooltip');
    expect(tip.textContent).toBe('旁观会话');
    expect(tip.getAttribute('data-spectate-tooltip')).toBe('1');
    expect(tip.style.fontSize).toBe('15px');
    expect(tip.style.pointerEvents).toBe('none');
    expect(tip.style.background).toContain('tooltip-bg');
    expect(tip.style.color).toContain('tooltip-label');
    expect(btn.contains(tip)).toBe(false);
    expect(document.body.contains(tip)).toBe(true);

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
