// @vitest-environment jsdom
/**
 * R-27 随身球默认不显示（保留 R-02 隐藏与设置开关机制）。
 * - 全新用户（localStorage 未存过键）时，真实桌面 shell.overlay 入口 OrbOverlay 不渲染随身球；
 * - setOrbVisible(true) 后 OrbOverlay 立即显示；setOrbVisible(false) 后立即消失；
 * - isOrbVisible() 对无存储键返回 false、显式 "1" 返回 true、显式 "0" 返回 false；
 * - 重新挂载/重新订阅沿用持久化值；直接挂载 <CompanionOrb> 的预览/旧测试在未设置时仍默认可见。
 */
import { act, cleanup, render, screen } from "@testing-library/react";
import type { ComponentType } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CompanionOrb } from "../src/client/agent/overlay/CompanionOrb.tsx";
import {
  isOrbVisible,
  ORB_VISIBLE_STORAGE_KEY,
  setOrbVisible,
} from "../src/client/agent/overlay/orbVisibility.ts";
import { registerHomeOverlay } from "../src/client/agent/overlay/registerHomeOverlay.ts";

function jsonResponse(body: unknown, status = 200): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as unknown as Response;
}

// Node 24 shadows jsdom's window.localStorage with an unavailable built-in (same shim as v3-fb-s6-sidebar.test.tsx).
function memoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() { return data.size; },
    clear() { data.clear(); },
    getItem(key) { return data.has(key) ? (data.get(key) as string) : null; },
    key(index) { return Array.from(data.keys())[index] ?? null; },
    removeItem(key) { data.delete(key); },
    setItem(key, value) { data.set(String(key), String(value)); },
  };
}

/** 通过真实 registerHomeOverlay 捕获挂在 shell.overlay 上的 OrbOverlay 组件。 */
function mountOverlayRegistration(): { Overlay: ComponentType; dispose: () => void } {
  let overlay: ComponentType | null = null;
  const ctx = {
    slots: {
      inject(_name: string, factory: () => unknown) {
        const inner = factory();
        return typeof inner === "function" ? inner : () => {};
      },
      register(options: Record<string, unknown>, component: unknown) {
        if (options["name"] === "shell.overlay") overlay = component as ComponentType;
        return () => {};
      },
    },
  };
  const dispose = registerHomeOverlay(ctx);
  if (!overlay) {
    dispose();
    throw new Error("registerHomeOverlay did not register shell.overlay");
  }
  return { Overlay: overlay, dispose };
}

const overlayCleanups: Array<() => void> = [];

beforeEach(() => {
  const storage = memoryStorage();
  Object.defineProperty(window, "localStorage", { value: storage, configurable: true });
  try { Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true }); } catch { /* window === globalThis */ }
  localStorage.removeItem(ORB_VISIBLE_STORAGE_KEY);
  vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ ok: true, data: { messages: [], settings: {} } })));
});

afterEach(() => {
  cleanup();
  while (overlayCleanups.length > 0) overlayCleanups.pop()?.();
  localStorage.removeItem(ORB_VISIBLE_STORAGE_KEY);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("R-27 随身球默认不显示（R-02 开关机制保留）", () => {
  it("全新用户（无存储键）渲染 shell.overlay 入口 OrbOverlay 时不渲染随身球", () => {
    expect(localStorage.getItem(ORB_VISIBLE_STORAGE_KEY)).toBeNull();
    expect(isOrbVisible()).toBe(false);
    const { Overlay, dispose } = mountOverlayRegistration();
    overlayCleanups.push(dispose);
    render(<Overlay />);
    expect(screen.queryByTestId("companion-orb")).toBeNull();
    expect(screen.queryByTestId("companion-orb-layer")).toBeNull();
    expect(screen.queryByTestId("companion-bubble")).toBeNull();
  });

  it("setOrbVisible(true) 后 OrbOverlay 立即显示随身球；setOrbVisible(false) 后立即消失", () => {
    const { Overlay, dispose } = mountOverlayRegistration();
    overlayCleanups.push(dispose);
    render(<Overlay />);
    expect(screen.queryByTestId("companion-orb")).toBeNull();

    act(() => { setOrbVisible(true); });
    const orb = screen.getByTestId("companion-orb");
    expect(orb.style.width).toBe("48px");
    expect(orb.style.height).toBe("48px");
    expect(orb.style.pointerEvents).toBe("auto");
    expect(screen.getByTestId("companion-orb-layer").style.pointerEvents).toBe("none");
    expect(screen.getByTestId("companion-orb-anchor").style.pointerEvents).toBe("none");
    expect(localStorage.getItem(ORB_VISIBLE_STORAGE_KEY)).toBe("1");
    expect(isOrbVisible()).toBe(true);

    act(() => { setOrbVisible(false); });
    expect(screen.queryByTestId("companion-orb")).toBeNull();
    expect(screen.queryByTestId("companion-orb-layer")).toBeNull();
    expect(localStorage.getItem(ORB_VISIBLE_STORAGE_KEY)).toBe("0");
    expect(isOrbVisible()).toBe(false);
  });

  it("重新挂载/重新订阅后沿用持久化值：无键隐藏、\"1\" 显示、\"0\" 隐藏", () => {
    const first = mountOverlayRegistration();
    overlayCleanups.push(first.dispose);
    const firstView = render(<first.Overlay />);
    expect(screen.queryByTestId("companion-orb")).toBeNull();
    expect(isOrbVisible()).toBe(false);
    firstView.unmount();
    overlayCleanups.pop()?.();

    // 用户主动开启并持久化 "1"，卸载后模拟刷新重新订阅仍应显示。
    act(() => { setOrbVisible(true); });
    expect(localStorage.getItem(ORB_VISIBLE_STORAGE_KEY)).toBe("1");
    expect(isOrbVisible()).toBe(true);
    const second = mountOverlayRegistration();
    overlayCleanups.push(second.dispose);
    const secondView = render(<second.Overlay />);
    expect(screen.getByTestId("companion-orb")).toBeTruthy();
    secondView.unmount();
    overlayCleanups.pop()?.();

    // 显式隐藏存 "0"，重新订阅后不显示；清掉存储键回到默认隐藏。
    act(() => { setOrbVisible(false); });
    expect(localStorage.getItem(ORB_VISIBLE_STORAGE_KEY)).toBe("0");
    expect(isOrbVisible()).toBe(false);
    const third = mountOverlayRegistration();
    overlayCleanups.push(third.dispose);
    const thirdView = render(<third.Overlay />);
    expect(screen.queryByTestId("companion-orb")).toBeNull();
    thirdView.unmount();
    localStorage.removeItem(ORB_VISIBLE_STORAGE_KEY);
    expect(isOrbVisible()).toBe(false);
    const fourth = mountOverlayRegistration();
    overlayCleanups.push(fourth.dispose);
    render(<fourth.Overlay />);
    expect(screen.queryByTestId("companion-orb")).toBeNull();
  });

  it("直接挂载 <CompanionOrb> 的预览/独立测试在未设置偏好时仍默认可见，显式关闭仍隐藏", () => {
    expect(localStorage.getItem(ORB_VISIBLE_STORAGE_KEY)).toBeNull();
    const view = render(<CompanionOrb containerMode="fixed" />);
    expect(screen.getByTestId("companion-orb")).toBeTruthy();
    act(() => { setOrbVisible(false); });
    expect(screen.queryByTestId("companion-orb")).toBeNull();
    act(() => { setOrbVisible(true); });
    expect(screen.getByTestId("companion-orb")).toBeTruthy();
    view.unmount();
    localStorage.removeItem(ORB_VISIBLE_STORAGE_KEY);
    render(<CompanionOrb containerMode="relative" />);
    expect(screen.getByTestId("companion-orb").style.width).toBe("48px");
  });
});
