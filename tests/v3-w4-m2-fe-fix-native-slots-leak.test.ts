/**
 * W4 M2 FE 修复（registerNativeSlots 子项错误隔离）：
 * registerOnboardingEntries 中途抛错时，前面已注册的 3 个槽位 disposer 仍能被总 dispose 清理。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerNativeSlots } from "../src/client/native-slots/registerNativeSlots.ts";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("registerNativeSlots — 子项中途抛错的 disposer 回收", () => {
  it("第 3 个槽位成功、第 4 步（commandUi 直读）抛错：总 disposer 仍清理全部已成功槽位（无泄漏）", () => {
    const injectedNames: string[] = [];
    const disposedNames: string[] = [];
    const slots = {
      inject(name: string, factory: () => unknown) {
        injectedNames.push(name);
        let inner: unknown;
        try { inner = factory(); } catch { inner = undefined; }
        return () => {
          disposedNames.push(name);
          if (typeof inner === "function") { try { (inner as () => void)(); } catch { /* ignore */ } }
        };
      },
      register() { return () => {}; },
    };
    const ctx: Record<string, unknown> = {
      slots,
      get() { return undefined; },
      effect(fn: () => unknown) { return fn(); },
    };
    // O1 类真 Cordis 行为：未 inject 时直接读 ctx.commandUi 的属性访问抛错（registerOnboardingEntries 中途在此抛）。
    Object.defineProperty(ctx, "commandUi", {
      get() { throw new Error('cannot get property "commandUi" without inject'); },
    });
    const dispose = registerNativeSlots(ctx);
    const onboardingSlots = injectedNames.filter((n) => n === "conversation.chat.commandview" || n === "conversation.input.dock");
    expect(onboardingSlots.length).toBeGreaterThanOrEqual(3); // 3 个槽位已成功注册
    expect(() => dispose()).not.toThrow();
    const disposedOnboarding = disposedNames.filter((n) => n === "conversation.chat.commandview" || n === "conversation.input.dock");
    expect(disposedOnboarding.length).toBe(onboardingSlots.length); // 一个不漏
  });
});
