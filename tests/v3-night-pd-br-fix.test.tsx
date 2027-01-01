// @vitest-environment jsdom
/**
 * BR-PD Y3 回归（Phase 3 更新）：self 三个独立锚点；经典二级入口退役后
 * 「更多设置」仍可独立聚焦，且设置内不再存在任何经典面板入口。
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearSuperfishCache, uiMemory } from "../src/client/cache.ts";
import { FiveShellSettingsPage } from "../src/client/stage-n1/shell/ShellFiveBridge.tsx";

const originalFetch = globalThis.fetch;
let originalScrollIntoView: typeof Element.prototype.scrollIntoView | undefined;

beforeEach(() => {
  clearSuperfishCache();
  uiMemory.lastSettingsGroup = "executors";
  originalScrollIntoView = Element.prototype.scrollIntoView;
  Element.prototype.scrollIntoView = vi.fn() as unknown as typeof Element.prototype.scrollIntoView;
});
afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  clearSuperfishCache();
  Element.prototype.scrollIntoView = originalScrollIntoView as typeof Element.prototype.scrollIntoView;
  vi.restoreAllMocks();
});

function jsonResponse(payload: unknown, status = 200): Response {
  const text = JSON.stringify(payload);
  return { ok: status >= 200 && status < 300, status, text: async () => text } as unknown as Response;
}
function apiOk(data: unknown): Response {
  return jsonResponse({ ok: true, data, error: null, meta: { ts: "2026-12-27T00:00:00.000Z", durationMs: 1 } });
}

describe("BR-PD Y3 设置索引锚点与焦点落点", () => {
  it("三个 self 独立锚点存在，跳「更多设置」后焦点落在 self-more 容器而非「唤醒超级肥鱼」按钮", async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/settings/overview")) {
        return apiOk({ executors: [], budgets: [], deciders: [], policies: [], audits: [], backups: [], prefs: { quietMode: false, themeMode: "auto" } });
      }
      if (url.includes("/health")) return apiOk({ ok: true });
      if (url.includes("/doctor")) return apiOk({ ok: true, checks: [] });
      return apiOk({});
    }) as unknown as typeof fetch;
    const onOpenSelfHome = vi.fn();
    render(<FiveShellSettingsPage isActive onOpenSelfHome={onOpenSelfHome} />);
    fireEvent.change(screen.getByLabelText("查找设置"), { target: { value: "更多设置" } });
    fireEvent.click(screen.getByRole("option", { name: /更多设置/ }));
    await waitFor(() => expect(screen.getByRole("button", { name: "超级肥鱼" }).getAttribute("aria-current")).toBe("page"));
    const selfSlot = await waitFor(() => {
      const slot = document.querySelector<HTMLElement>('[data-group-slot="self"]');
      expect(slot).toBeTruthy();
      return slot!;
    });
    await waitFor(() => expect(selfSlot.querySelector('[data-setting-anchor="self-more"]')?.getAttribute("data-setting-flash")).toBe("1"));
    const wake = selfSlot.querySelector<HTMLElement>('[data-setting-anchor="self-wake"]');
    const batch = selfSlot.querySelector<HTMLElement>('[data-setting-anchor="self-batch-auth"]');
    const more = selfSlot.querySelector<HTMLElement>('[data-setting-anchor="self-more"]');
    expect(wake).toBeTruthy();
    expect(batch).toBeTruthy();
    expect(more).toBeTruthy();
    for (const el of [wake!, batch!, more!]) {
      expect(el.tagName).toBe("SECTION");
      expect(el.closest("[hidden]")).toBeNull();
    }
    // 三块内容都在各自锚点容器内；经典高级设置面板入口已物理退役。
    expect(within(wake!).getByRole("button", { name: "唤醒超级肥鱼" })).toBeTruthy();
    expect(within(batch!).getByRole("button", { name: /一键全能力授权/ })).toBeTruthy();
    expect(within(more!).getByRole("button", { name: "存储与语料" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /经典高级设置面板|经典面板/ })).toBeNull();
    expect(selfSlot.querySelector('[data-setting-anchor="self-classic"]')).toBeNull();
    expect(selfSlot.textContent ?? "").not.toContain("经典高级设置面板");
    // 焦点只落在锚点容器本身（可被读屏朗读），而不是容器里的第一个按钮。
    expect(more!.getAttribute("tabindex")).toBe("-1");
    expect(document.activeElement).toBe(more);
    expect(document.activeElement).not.toBe(within(wake!).getByRole("button", { name: "唤醒超级肥鱼" }));
    expect(onOpenSelfHome).not.toHaveBeenCalled();
  });
});
