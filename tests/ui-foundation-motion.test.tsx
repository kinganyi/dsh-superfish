// @vitest-environment jsdom
/**
 * Foundation motion contract tests (`tests/ui-foundation-motion.test.tsx`).
 *
 * Covers:
 *  - UI_MOTION_CSS / SF_MOTION token values, reduced-motion guardrails and a
 *    mutation self-proof (mutated copies MUST fail `isMotionCssSafe`).
 *  - `usePrefersReducedMotion` live matchMedia updates.
 *  - `useFirstEnter` StrictMode-safe `data-entered="true"` (only once).
 *  - `<SfPresence>` transitionend-driven exit, capped cancellable fallback
 *    timer, and rapid reopen interrupting a pending unmount.
 *  - `<SfFocusCorners>` four-corner frame markup.
 */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { StrictMode, type ReactElement } from "react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SfFocusCorners,
  SfPresence,
  useFirstEnter,
  usePrefersReducedMotion,
} from "../src/client/components/ui/motion.tsx";
import {
  SF_MOTION,
  UI_MOTION_CSS,
  isMotionCssSafe,
  motionCssViolations,
} from "../src/client/styles/motion.ts";

const originalMatchMedia = Object.getOwnPropertyDescriptor(window, "matchMedia");
const originalRaf = Object.getOwnPropertyDescriptor(window, "requestAnimationFrame");
const originalCaf = Object.getOwnPropertyDescriptor(window, "cancelAnimationFrame");

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  if (originalMatchMedia) Object.defineProperty(window, "matchMedia", originalMatchMedia);
  else {
    try {
      delete (window as unknown as Record<string, unknown>).matchMedia;
    } catch {
      // ignore non-configurable environments
    }
  }
  if (originalRaf) Object.defineProperty(window, "requestAnimationFrame", originalRaf);
  if (originalCaf) Object.defineProperty(window, "cancelAnimationFrame", originalCaf);
});

function fireTransitionEnd(el: Element, propertyName: string): void {
  const event = new Event("transitionend", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "propertyName", { value: propertyName });
  act(() => {
    el.dispatchEvent(event);
  });
}

describe("UI_MOTION_CSS 工程护栏与可失败自证", () => {
  it("原生 CSS 通过合规检查：无 !important、无裸 hex、reduced-motion 到位", () => {
    expect(isMotionCssSafe(UI_MOTION_CSS)).toBe(true);
    expect(motionCssViolations(UI_MOTION_CSS)).toEqual([]);
    expect(UI_MOTION_CSS).not.toContain("!important");
    expect(UI_MOTION_CSS).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(UI_MOTION_CSS).not.toMatch(/transition[^:;{}]*:\s*all\b/);
    // Primitive hooks present.
    for (const needle of [
      ".sf-press",
      ".sf-press:active:not(:disabled)",
      "transform: scale(0.97)",
      ".sf-check-pop",
      "stroke-dasharray: 24",
      "stroke-dashoffset: 24",
      "stroke-dashoffset: 0",
      ".sf-stagger-in > *",
      '.sf-stagger-in[data-entered="true"] > *',
      ".sf-layer-in",
      "@keyframes sf-layer-in",
      "@keyframes sf-focus-breathe",
      ".sf-focus-corners",
      ".sf-ui-presence",
      ".sf-ui-tab-indicator",
      ".sf-ui-spinner",
      ".sf-ui-switch-thumb",
      ".sf-tabs-no-motion",
    ]) {
      expect(UI_MOTION_CSS, needle).toContain(needle);
    }
  });

  it("reduced-motion 内 animation: none、位移/循环禁用、仅 opacity/background-color/border-color 过渡且 120–180ms，严禁 scale: 1", () => {
    const start = UI_MOTION_CSS.indexOf("@media (prefers-reduced-motion: reduce)");
    expect(start).toBeGreaterThan(-1);
    const reduced = UI_MOTION_CSS.slice(start);
    expect(reduced).toContain("animation: none;");
    expect(reduced).toContain("transform: none;");
    expect(reduced).toContain("scale: none;");
    expect(reduced).not.toMatch(/scale\s*:\s*1(?:\s|;|\})/);
    expect(reduced).toContain("transition: opacity 140ms linear, background-color 140ms linear, border-color 140ms linear;");
    expect(reduced).not.toMatch(/transition[^:;{}]*:\s*[^;]*\b(width|height|transform|inset)\b/);
    // Focus halo breathes via opacity only (0.55 <-> 0.9, 4.2s).
    expect(UI_MOTION_CSS).toContain("animation: sf-focus-breathe 4200ms var(--sf-ease-out) infinite alternate;");
    const breatheStart = UI_MOTION_CSS.indexOf("@keyframes sf-focus-breathe");
    const breatheBlock = UI_MOTION_CSS.slice(breatheStart, UI_MOTION_CSS.indexOf("}", UI_MOTION_CSS.indexOf("100%", breatheStart)) + 1);
    expect(breatheBlock).toContain("opacity: 0.55");
    expect(breatheBlock).toContain("opacity: 0.9");
    expect(breatheBlock).not.toMatch(/transform|scale|width|height/);
  });

  it("仅极小指示器允许 width 过渡；stagger 每项 45ms、前 8 项总时长 <600ms", () => {
    expect(UI_MOTION_CSS).toContain("transition-property: transform, width;");
    expect(UI_MOTION_CSS).toContain(".sf-ui-tab-indicator.sf-tabs-no-motion");
    expect(UI_MOTION_CSS).toContain("calc(45ms * min(var(--sf-stagger-index, 0), 7))");
    expect(UI_MOTION_CSS).toContain(".sf-stagger-in > :nth-child(8) { --sf-stagger-index: 7; }");
    expect(UI_MOTION_CSS).toContain(".sf-stagger-in > :nth-child(n+9) { --sf-stagger-index: 7; }");
    expect(SF_MOTION.staggerStepMs * (SF_MOTION.staggerMaxItems - 1) + SF_MOTION.releaseMs).toBeLessThan(600);
    // No non-indicator rule may transition width/height.
    const withoutReduced = UI_MOTION_CSS.slice(0, UI_MOTION_CSS.indexOf("@media (prefers-reduced-motion: reduce)"));
    const ruleRe = /([^{}]+)\{([^{}]*)\}/g;
    for (const rule of withoutReduced.replace(/@keyframes[^{]+\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g, "").matchAll(ruleRe)) {
      const body = rule[2];
      if (!/\btransition(?:-property)?\s*:\s*[^;]*\b(width|height)\b/.test(body)) continue;
      expect(rule[1]).toContain(".sf-ui-tab-indicator");
    }
  });

  it("内存变异自证：scale: 1 / 0.01ms / 过渡 width / 呼吸动位移 / !important 均被判坏", () => {
    // 1) reduced-motion 里写 scale: 1（契约点名禁止）
    const badScale = UI_MOTION_CSS.replace("scale: none;", "scale: 1;");
    expect(badScale).not.toBe(UI_MOTION_CSS);
    expect(isMotionCssSafe(badScale)).toBe(false);
    expect(motionCssViolations(badScale)).toContain("reduced:scale-1-forbidden");

    // 2) reduced-motion 过渡时长 0.01ms（低于 120–180ms 下限）
    const badTiming = UI_MOTION_CSS.replace("opacity 140ms linear", "opacity 0.01ms linear");
    expect(badTiming).not.toBe(UI_MOTION_CSS);
    expect(isMotionCssSafe(badTiming)).toBe(false);
    expect(motionCssViolations(badTiming).some((v) => v.startsWith("reduced:duration-out-of-range"))).toBe(true);

    // 3) 普通容器过渡 width
    const badWidth = `${UI_MOTION_CSS}\n.sf-ui-card { transition: width 185ms var(--sf-ease-out); }\n`;
    expect(isMotionCssSafe(badWidth)).toBe(false);
    expect(motionCssViolations(badWidth)).toContain("transition-size-forbidden:.sf-ui-card");

    // 4) 呼吸动画里夹带形变
    const badBreathe = UI_MOTION_CSS.replace(
      "  0% { opacity: 0.55; }\n  100% { opacity: 0.9; }",
      "  0% { opacity: 0.55; transform: scale(0.9); }\n  100% { opacity: 0.9; }",
    );
    expect(badBreathe).not.toBe(UI_MOTION_CSS);
    expect(isMotionCssSafe(badBreathe)).toBe(false);
    expect(motionCssViolations(badBreathe)).toContain("focus-breathe:only-opacity-allowed");

    // 5) !important
    const badImportant = `${UI_MOTION_CSS}\n.sf-press { transform: none !important; }\n`;
    expect(isMotionCssSafe(badImportant)).toBe(false);
    expect(motionCssViolations(badImportant)).toContain("important-forbidden");
  });

  it("SF_MOTION 常量：曲线与时长符合契约", () => {
    expect(SF_MOTION.easeOut).toBe("cubic-bezier(0.22, 1, 0.36, 1)");
    expect(SF_MOTION.easeIn).toBe("cubic-bezier(0.4, 0, 1, 1)");
    expect(SF_MOTION.easeSpringSoft).toBe("cubic-bezier(0.34, 1.4, 0.64, 1)");
    expect(SF_MOTION.pressMs).toBe(80);
    expect(SF_MOTION.releaseMs).toBe(185);
    expect(SF_MOTION.hoverFastMs).toBeGreaterThanOrEqual(110);
    expect(SF_MOTION.hoverSlowMs).toBeLessThanOrEqual(150);
    expect(SF_MOTION.hoverMs).toBeGreaterThanOrEqual(110);
    expect(SF_MOTION.hoverMs).toBeLessThanOrEqual(150);
    expect(SF_MOTION.layerMs).toBe(185);
    expect(SF_MOTION.enterMs).toBe(200);
    expect(SF_MOTION.panelMs).toBe(280);
    expect(SF_MOTION.staggerStepMs).toBe(45);
    expect(SF_MOTION.staggerMaxItems).toBe(8);
    expect(SF_MOTION.checkMs).toBe(220);
    expect(SF_MOTION.switchThumbMs).toBe(200);
    expect(SF_MOTION.switchTrackMs).toBe(150);
    expect(SF_MOTION.tabsMs).toBe(200);
    expect(SF_MOTION.focusCornersMs).toBe(240);
    expect(SF_MOTION.breatheMs).toBe(4200);
    expect(SF_MOTION.reducedTransitionMs).toBeGreaterThanOrEqual(120);
    expect(SF_MOTION.reducedTransitionMs).toBeLessThanOrEqual(180);
    expect(SF_MOTION.presenceCapMs).toBe(300);
    // CSS custom properties defined once, matching the TS values.
    expect(UI_MOTION_CSS.split("--sf-ease-out:").length - 1).toBe(1);
    expect(UI_MOTION_CSS.split("--sf-ease-in:").length - 1).toBe(1);
    expect(UI_MOTION_CSS.split("--sf-ease-spring-soft:").length - 1).toBe(1);
    expect(UI_MOTION_CSS).toContain(`--sf-ease-out: ${SF_MOTION.easeOut};`);
    expect(UI_MOTION_CSS).toContain(`--sf-ease-in: ${SF_MOTION.easeIn};`);
    expect(UI_MOTION_CSS).toContain(`--sf-ease-spring-soft: ${SF_MOTION.easeSpringSoft};`);
  });
});

describe("usePrefersReducedMotion", () => {
  function Harness(): ReactElement {
    const reduced = usePrefersReducedMotion();
    return <span data-testid="reduced">{String(reduced)}</span>;
  }

  it("读取 matchMedia 初值并响应 change 事件，卸载时移除监听", () => {
    let matches = true;
    const listeners = new Set<(event: { matches: boolean }) => void>();
    const mql = {
      get matches() {
        return matches;
      },
      media: "(prefers-reduced-motion: reduce)",
      addEventListener: vi.fn((type: string, fn: (event: { matches: boolean }) => void) => {
        if (type === "change") listeners.add(fn);
      }),
      removeEventListener: vi.fn((type: string, fn: (event: { matches: boolean }) => void) => {
        if (type === "change") listeners.delete(fn);
      }),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
      onchange: null,
    };
    const matchMedia = vi.fn(() => mql);
    Object.defineProperty(window, "matchMedia", { configurable: true, writable: true, value: matchMedia });

    const { unmount } = render(<Harness />);
    expect(screen.getByTestId("reduced").textContent).toBe("true");
    expect(matchMedia).toHaveBeenCalledWith("(prefers-reduced-motion: reduce)");
    expect(listeners.size).toBe(1);

    act(() => {
      matches = false;
      for (const fn of [...listeners]) fn({ matches: false });
    });
    expect(screen.getByTestId("reduced").textContent).toBe("false");

    act(() => {
      matches = true;
      for (const fn of [...listeners]) fn({ matches: true });
    });
    expect(screen.getByTestId("reduced").textContent).toBe("true");

    unmount();
    expect(listeners.size).toBe(0);
  });

  it("matchMedia 不可用时安全回落 false 且不抛错", () => {
    Object.defineProperty(window, "matchMedia", { configurable: true, writable: true, value: undefined });
    render(<Harness />);
    expect(screen.getByTestId("reduced").textContent).toBe("false");
  });
});

describe("useFirstEnter", () => {
  it("StrictMode 双调用安全：首帧后设置 data-entered=true 且只设置一次", () => {
    type Frame = { id: number; cb: FrameRequestCallback; cancelled: boolean };
    const frames: Frame[] = [];
    let nextId = 1;
    Object.defineProperty(window, "requestAnimationFrame", {
      configurable: true,
      writable: true,
      value: vi.fn((cb: FrameRequestCallback) => {
        const frame: Frame = { id: nextId, cb, cancelled: false };
        nextId += 1;
        frames.push(frame);
        return frame.id;
      }),
    });
    Object.defineProperty(window, "cancelAnimationFrame", {
      configurable: true,
      writable: true,
      value: vi.fn((id: number) => {
        const frame = frames.find((entry) => entry.id === id);
        if (frame) frame.cancelled = true;
      }),
    });

    function List(): ReactElement {
      const ref = useFirstEnter<HTMLDivElement>();
      return (
        <div ref={ref} data-testid="stagger-list" className="sf-stagger-in">
          <span>第一项</span>
          <span>第二项</span>
        </div>
      );
    }

    render(
      <StrictMode>
        <List />
      </StrictMode>,
    );
    const el = screen.getByTestId("stagger-list");
    expect(el.getAttribute("data-entered")).toBeNull();
    const setAttributeSpy = vi.spyOn(el, "setAttribute");
    // StrictMode mounts, cleans up and re-mounts effects: exactly one live frame remains.
    const liveFrames = frames.filter((frame) => !frame.cancelled);
    expect(liveFrames).toHaveLength(1);
    act(() => {
      for (const frame of liveFrames) frame.cb(16);
    });
    expect(el.getAttribute("data-entered")).toBe("true");
    expect(setAttributeSpy.mock.calls.filter(([name]) => name === "data-entered")).toHaveLength(1);
    // Later renders do not replay the entrance.
    act(() => {
      for (const frame of frames) if (!frame.cancelled) frame.cb(32);
    });
    expect(setAttributeSpy.mock.calls.filter(([name]) => name === "data-entered")).toHaveLength(1);
  });
});

describe("SfPresence", () => {
  it("open=true 渲染 sf-ui-presence + sf-layer-in；初始 open=false 不渲染", () => {
    const closed = render(
      <SfPresence open={false}>
        <span>隐藏内容</span>
      </SfPresence>,
    );
    expect(screen.queryByText("隐藏内容")).toBeNull();
    closed.unmount();

    const { container } = render(
      <SfPresence open>
        <span>可见内容</span>
      </SfPresence>,
    );
    const wrapper = container.querySelector(".sf-ui-presence") as HTMLElement;
    expect(wrapper).toBeTruthy();
    expect(wrapper.classList.contains("sf-layer-in")).toBe(true);
    expect(wrapper.getAttribute("data-state")).toBe("open");
    expect(screen.getByText("可见内容")).toBeTruthy();
  });

  it("关闭时监听目标自身 opacity/transform 的 transitionend；子元素冒泡与其他属性不误触发", () => {
    const { rerender, container } = render(
      <SfPresence open>
        <span data-testid="child">内容</span>
      </SfPresence>,
    );
    rerender(
      <SfPresence open={false}>
        <span data-testid="child">内容</span>
      </SfPresence>,
    );
    const wrapper = container.querySelector(".sf-ui-presence") as HTMLElement;
    expect(wrapper.getAttribute("data-state")).toBe("closed");
    expect(screen.getByTestId("child")).toBeTruthy();

    // A bubbling transitionend from a child must be ignored.
    fireTransitionEnd(screen.getByTestId("child"), "opacity");
    expect(screen.getByTestId("child")).toBeTruthy();
    // Unrelated properties on the wrapper are ignored.
    fireTransitionEnd(wrapper, "background-color");
    expect(screen.getByTestId("child")).toBeTruthy();
    fireTransitionEnd(wrapper, "transform");
    expect(screen.queryByTestId("child")).toBeNull();
    expect(container.querySelector(".sf-ui-presence")).toBeNull();
  });

  it("无 transitionend 时由一次性兜底计时器收尾，且上限 300ms", () => {
    vi.useFakeTimers();
    const { rerender } = render(
      <SfPresence open duration={2000}>
        <span>兜底内容</span>
      </SfPresence>,
    );
    rerender(
      <SfPresence open={false} duration={2000}>
        <span>兜底内容</span>
      </SfPresence>,
    );
    act(() => {
      vi.advanceTimersByTime(299);
    });
    expect(screen.getByText("兜底内容")).toBeTruthy();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(screen.queryByText("兜底内容")).toBeNull();
  });

  it("快速关→开：open 重开后立即取消上次收尾，不会中途卸载", () => {
    vi.useFakeTimers();
    const { rerender } = render(
      <SfPresence open>
        <span>快速切换</span>
      </SfPresence>,
    );
    rerender(
      <SfPresence open={false}>
        <span>快速切换</span>
      </SfPresence>,
    );
    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(screen.getByText("快速切换")).toBeTruthy();
    rerender(
      <SfPresence open>
        <span>快速切换</span>
      </SfPresence>,
    );
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.getByText("快速切换")).toBeTruthy();
    expect(document.querySelector(".sf-ui-presence")?.getAttribute("data-state")).toBe("open");
    // A late transitionend while open must not unmount either.
    fireTransitionEnd(document.querySelector(".sf-ui-presence") as HTMLElement, "opacity");
    expect(screen.getByText("快速切换")).toBeTruthy();

    rerender(
      <SfPresence open={false}>
        <span>快速切换</span>
      </SfPresence>,
    );
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(screen.queryByText("快速切换")).toBeNull();
  });

  it("transitionend 在兜底计时器之前到达：立即收尾并清除计时器", () => {
    vi.useFakeTimers();
    const { rerender, container } = render(
      <SfPresence open>
        <span>提前收尾</span>
      </SfPresence>,
    );
    rerender(
      <SfPresence open={false}>
        <span>提前收尾</span>
      </SfPresence>,
    );
    const wrapper = container.querySelector(".sf-ui-presence") as HTMLElement;
    fireTransitionEnd(wrapper, "opacity");
    expect(screen.queryByText("提前收尾")).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("SfFocusCorners", () => {
  it("渲染四角框线，aria-hidden；active 时 data-active=true 并带 is-active", () => {
    const { container, rerender } = render(<SfFocusCorners />);
    const root = container.querySelector(".sf-focus-corners") as HTMLElement;
    expect(root).toBeTruthy();
    expect(root.getAttribute("aria-hidden")).toBe("true");
    expect(root.hasAttribute("data-active")).toBe(false);
    for (const corner of ["tl", "tr", "bl", "br"]) {
      expect(root.querySelector(`.sf-focus-corner-${corner}`)).toBeTruthy();
    }
    rerender(<SfFocusCorners active />);
    const activeRoot = container.querySelector(".sf-focus-corners") as HTMLElement;
    expect(activeRoot.getAttribute("data-active")).toBe("true");
    expect(activeRoot.classList.contains("is-active")).toBe(true);
  });
});

describe("motion.tsx 源文件护栏", () => {
  const source = readFileSync(resolve(process.cwd(), "src/client/components/ui/motion.tsx"), "utf8");

  it("SfPresence 用 transitionend + 可取消兜底计时器，无裸 setTimeout(..., 210) 盲切，无 !important/<small>", () => {
    expect(source).toContain("onTransitionEnd");
    expect(source).toContain("transitionend");
    expect(source).toContain("presenceCapMs");
    expect(source).toContain("clearTimeout");
    expect(source).toContain("clearTimer");
    expect(source).toContain("if (open) return;");
    expect(source).not.toMatch(/setTimeout\s*\([^,]+,\s*210\s*\)/);
    expect(source).not.toContain("!important");
    expect(source).not.toMatch(/<small[\s>]/);
    expect(source).not.toContain("您");
  });
});
