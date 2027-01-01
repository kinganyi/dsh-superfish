// @vitest-environment jsdom
/**
 * WP9 shell primitives UI verification (`tests/v3-wp9-surface-overlay.test.ts`).
 * Covers Mandate M-WP9-SHELL-1 item 7 UI criteria 1-5 plus spec `03` §3.2/§4/§5 details:
 * style tag idempotency & ref-counted retention, host theme MutationObserver sync, nested Esc
 * stack + `hasOpenModalOverlay()` + exact inert/scroll-lock restore + focus return, Tab trap
 * including owned `<SfSelect>` portal, dropdown-first Escape, shortcut shielding, dual-endpoint
 * backdrop close, deep Navigator context + `NavigatorPort` bridge + fallback, and unmount cleanup.
 */
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { createElement as h, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SfSurfaceScope,
} from "../src/client/platform/surface-scope.tsx";
import {
  SfDialog,
} from "../src/client/components/ui/SfDialog.tsx";
import {
  SfSelect,
} from "../src/client/components/ui/SfSelect.tsx";
import {
  NarrowStack,
  useNarrowStack,
} from "../src/client/components/ui/NarrowStack.tsx";
import {
  OverlayManager as OverlayRootWrapper,
  collectOverlayFocusables,
  getOverlayStack,
  hasOpenModalOverlay,
  isEventInsideOpenOverlay,
  useGlobalHotkeys,
} from "../src/client/platform/overlay-manager.ts";
import {
  NavigatorProvider,
  createSuperfishNavigator,
  getPendingDeepLink,
  ackPendingDeepLink,
  clearDeepLinkQueue,
  useSuperfishNavigator,
  type SfNavTarget,
} from "../src/client/platform/navigator.ts";
import type { NavigatorPort } from "../src/client/platform/ports.ts";

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function pressKeyOnActive(key: string, init: Record<string, unknown> = {}): void {
  const target = (document.activeElement instanceof HTMLElement ? document.activeElement : window) as HTMLElement | Window;
  fireEvent.keyDown(target, { key, bubbles: true, cancelable: true, ...init });
}

function styleTags(): NodeListOf<HTMLStyleElement> {
  return document.head.querySelectorAll('style[data-sf-surface-styles="v3"]');
}

function firstInertBodyChild(): HTMLElement | undefined {
  return Array.from(document.body.children).find(
    (el): el is HTMLElement => el instanceof HTMLElement && el.hasAttribute("inert"),
  );
}

beforeEach(() => {
  document.documentElement.removeAttribute("data-theme");
  document.documentElement.removeAttribute("data-ds-theme-source");
  document.documentElement.className = "";
  document.documentElement.style.colorScheme = "";
  document.body.removeAttribute("data-ds-dark-theme");
  document.body.style.overflow = "";
  clearDeepLinkQueue();
});

afterEach(() => {
  cleanup();
  clearDeepLinkQueue();
  // Hard invariant: every test must leave zero open overlays, portals or body locks behind.
  expect(getOverlayStack().length).toBe(0);
  expect(hasOpenModalOverlay()).toBe(false);
  expect(document.querySelectorAll("[data-sf-portal-root]").length).toBe(0);
  expect(document.body.hasAttribute("data-sf-modal-open")).toBe(false);
  expect(firstInertBodyChild()).toBeUndefined();
  document.body.style.overflow = "";
  document.documentElement.removeAttribute("data-theme");
  document.documentElement.className = "";
  document.documentElement.style.colorScheme = "";
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("WP9 SfSurfaceScope & style injection", () => {
  it("1. 同时挂载 3 个 SfSurfaceScope 只有 1 个 style 标签，卸载部分仍保留、全卸载后清理", () => {
    function Harness(props: { count: number }): React.ReactElement {
      const scopes = [
        h(SfSurfaceScope, { key: "a", density: "full", zone: "home" }, h("span", null, "A")),
        h(SfSurfaceScope, { key: "b", density: "compact", zone: "library" }, h("span", null, "B")),
        h(SfSurfaceScope, { key: "c", density: "compact", zone: "settings", appShell: true }, h("span", null, "C")),
      ];
      return h("div", null, ...scopes.slice(0, props.count));
    }

    const { rerender, unmount } = render(h(Harness, { count: 3 }));
    expect(styleTags().length).toBe(1);
    expect(styleTags()[0]!.textContent).toContain("container-type: inline-size");
    expect(styleTags()[0]!.textContent).not.toContain("container-type: size");

    const roots = document.querySelectorAll(".sf-root.sf-surface-scope.sf-atlas");
    expect(roots.length).toBe(3);
    expect(roots[0]!.classList.contains("sf-app-shell")).toBe(false);
    expect(roots[2]!.classList.contains("sf-app-shell")).toBe(true);
    expect(roots[0]!.getAttribute("data-density")).toBe("full");
    expect(roots[1]!.getAttribute("data-zone")).toBe("library");
    expect((roots[0] as HTMLElement).style.getPropertyValue("--sf-accent")).not.toBe("");
    expect((roots[0] as HTMLElement).style.getPropertyValue("--sf-height")).not.toBe("");

    rerender(h(Harness, { count: 2 }));
    expect(styleTags().length).toBe(1);
    expect(document.querySelectorAll(".sf-root.sf-surface-scope.sf-atlas").length).toBe(2);

    unmount();
    expect(styleTags().length).toBe(0);
  });

  it("已有外部 style 标签时复用不改写、卸载后绝不误删外部标签", () => {
    const external = document.createElement("style");
    external.setAttribute("data-sf-surface-styles", "v3");
    external.textContent = "/* external-host-tag */";
    document.head.appendChild(external);
    try {
      const { unmount } = render(
        h("div", null,
          h(SfSurfaceScope, { density: "compact", zone: "projects" }, "x"),
          h(SfSurfaceScope, { density: "full", zone: "bots" }, "y"),
        ),
      );
      expect(styleTags().length).toBe(1);
      expect(styleTags()[0]!.textContent).toBe("/* external-host-tag */");
      unmount();
      expect(styleTags().length).toBe(1);
      expect(external.isConnected).toBe(true);
    } finally {
      external.remove();
    }
  });

  it("监听 documentElement data-theme/class 的 MutationObserver 同步明暗主题到 CSS 变量，显式 theme prop 优先", async () => {
    const { container, rerender } = render(
      h(SfSurfaceScope, { density: "full", zone: "home" }, h("span", null, "主题内容")),
    );
    const scopeEl = container.querySelector(".sf-surface-scope") as HTMLElement;
    expect(scopeEl.getAttribute("data-theme")).toBe("light");
    const lightBg = scopeEl.style.getPropertyValue("--sf-bg");

    await act(async () => {
      document.documentElement.setAttribute("data-theme", "dark");
      await Promise.resolve();
    });
    expect(scopeEl.getAttribute("data-theme")).toBe("dark");
    expect(scopeEl.style.getPropertyValue("--sf-bg")).toBe("#0b1326");
    expect(scopeEl.style.getPropertyValue("--sf-bg")).not.toBe(lightBg);

    await act(async () => {
      document.documentElement.removeAttribute("data-theme");
      document.documentElement.classList.add("dark");
      await Promise.resolve();
    });
    expect(scopeEl.getAttribute("data-theme")).toBe("dark");

    await act(async () => {
      document.documentElement.classList.remove("dark");
      await Promise.resolve();
    });
    expect(scopeEl.getAttribute("data-theme")).toBe("light");

    await act(async () => {
      document.documentElement.setAttribute("data-theme", "dark");
      await Promise.resolve();
    });
    rerender(h(SfSurfaceScope, { density: "full", zone: "home", theme: "light" }, "显式亮色"));
    expect(scopeEl.getAttribute("data-theme")).toBe("light");
  });

  it("ResizeObserver 观察根高度写 --sf-height 并在卸载时 disconnect", () => {
    let observedEl: Element | null = null;
    const disconnectSpy = vi.fn();
    class FakeResizeObserver {
      readonly callback: ResizeObserverCallback;
      constructor(cb: ResizeObserverCallback) {
        this.callback = cb;
      }
      observe(el: Element): void {
        observedEl = el;
        this.callback(
          [{ contentRect: { height: 456 } } as unknown as ResizeObserverEntry],
          this as unknown as ResizeObserver,
        );
      }
      unobserve(): void {}
      disconnect(): void {
        disconnectSpy();
      }
    }
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);

    const { container, unmount } = render(h(SfSurfaceScope, { density: "full", zone: "home" }, "尺寸"));
    const el = container.querySelector(".sf-surface-scope") as HTMLElement;
    expect(observedEl).toBe(el);
    expect(el.style.getPropertyValue("--sf-height")).toBe("456px");
    unmount();
    expect(disconnectSpy).toHaveBeenCalled();
  });
});

describe("WP9 OverlayManager & SfDialog modal stack", () => {
  function NestedHarness(): React.ReactElement {
    const [openA, setOpenA] = useState(false);
    const [openB, setOpenB] = useState(false);
    return h(
      "div",
      null,
      h("button", { type: "button", onClick: () => setOpenA(true) }, "打开底层弹窗"),
      h(
        SfDialog,
        {
          open: openA,
          title: "底层弹窗",
          width: 640,
          onClose: () => setOpenA(false),
          footer: h("button", { type: "button", onClick: () => setOpenB(true) }, "打开上层确认"),
        },
        h("input", { "aria-label": "底层输入" }),
        h(
          SfDialog,
          { open: openB, title: "上层确认", dismissOnBackdrop: true, onClose: () => setOpenB(false) },
          h("p", null, "请确认是否继续"),
        ),
      ),
      h("button", { type: "button" }, "背景按钮"),
    );
  }

  it("2. 嵌套 2 个 SfDialog 按 Esc 只关顶层再关底层，hasOpenModalOverlay 与 inert 精确切换、不锁页面滚动，焦点归还触发元素", async () => {
    document.body.style.overflow = "scroll";
    render(h(NestedHarness));
    const triggerBtn = screen.getByRole("button", { name: "打开底层弹窗" }) as HTMLButtonElement;
    triggerBtn.focus();
    fireEvent.click(triggerBtn);
    await flushMicrotasks();

    expect(hasOpenModalOverlay()).toBe(true);
    expect(getOverlayStack().length).toBe(1);
    const dialogA = screen.getByRole("dialog", { name: "底层弹窗" });
    expect(dialogA.getAttribute("aria-modal")).toBe("true");
    expect(dialogA.getAttribute("aria-labelledby")).toBeTruthy();
    expect(dialogA.querySelector("h2")?.textContent).toBe("底层弹窗");
    expect(dialogA.querySelector('button[aria-label="关闭"]')).toBeTruthy();
    expect(dialogA.style.getPropertyValue("--sf-dialog-w")).toBe("640px");

    // Background is inert and hidden from AT, dialog is NOT inside inert subtree.
    const inertBg = firstInertBodyChild();
    expect(inertBg).toBeTruthy();
    expect(inertBg!.contains(dialogA)).toBe(false);
    expect(dialogA.closest("[inert]")).toBeNull();
    expect(inertBg!.getAttribute("aria-hidden")).toBe("true");
    expect(document.body.style.overflow).toBe("scroll");
    expect(document.body.getAttribute("data-sf-modal-open")).toBe("true");
    expect(dialogA.contains(document.activeElement)).toBe(true);

    // Open nested confirm B.
    const openBButton = screen.getByRole("button", { name: "打开上层确认" }) as HTMLButtonElement;
    openBButton.focus();
    fireEvent.click(openBButton);
    await flushMicrotasks();

    expect(getOverlayStack().length).toBe(2);
    expect(screen.getAllByRole("dialog").length).toBe(2);
    const dialogB = screen.getByRole("dialog", { name: "上层确认" });
    const portalRootA = dialogA.closest(".sf-dialog-portal-root") as HTMLElement;
    const portalRootB = dialogB.closest(".sf-dialog-portal-root") as HTMLElement;
    expect(Number.parseInt(portalRootB.style.zIndex, 10)).toBeGreaterThan(
      Number.parseInt(portalRootA.style.zIndex, 10),
    );

    // First Escape closes ONLY B; A remains open, modal flag stays true, body stays locked.
    pressKeyOnActive("Escape");
    await flushMicrotasks();
    expect(getOverlayStack().length).toBe(1);
    expect(screen.queryByRole("dialog", { name: "上层确认" })).toBeNull();
    expect(screen.getByRole("dialog", { name: "底层弹窗" })).toBeTruthy();
    expect(hasOpenModalOverlay()).toBe(true);
    expect(inertBg!.hasAttribute("inert")).toBe(true);
    expect(document.body.style.overflow).toBe("scroll");
    // Focus returned to the button inside A that triggered B.
    expect(document.activeElement).toBe(openBButton);

    // Second Escape closes A and restores background inert/aria-hidden/scroll and focus.
    pressKeyOnActive("Escape");
    await flushMicrotasks();
    expect(getOverlayStack().length).toBe(0);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(hasOpenModalOverlay()).toBe(false);
    expect(document.body.hasAttribute("inert")).toBe(false);
    expect(inertBg!.hasAttribute("inert")).toBe(false);
    expect(inertBg!.hasAttribute("aria-hidden")).toBe(false);
    expect(document.body.style.overflow).toBe("scroll");
    expect(document.body.hasAttribute("data-sf-modal-open")).toBe(false);
    expect(document.activeElement).toBe(triggerBtn);
  });

  it("原本就有 inert/aria-hidden 的背景元素在弹窗关闭后恢复原值不误删", async () => {
    const bg = document.createElement("div");
    bg.setAttribute("inert", "");
    bg.setAttribute("aria-hidden", "false");
    document.body.appendChild(bg);
    try {
      const { unmount } = render(h(SfDialog, { open: true, title: "临时弹窗", onClose: () => {} }, "正文"));
      await flushMicrotasks();
      expect(bg.hasAttribute("inert")).toBe(true);
      expect(bg.getAttribute("aria-hidden")).toBe("true");
      unmount();
      expect(bg.hasAttribute("inert")).toBe(true);
      expect(bg.getAttribute("aria-hidden")).toBe("false");
      expect(document.body.style.overflow).toBe("");
    } finally {
      bg.remove();
    }
  });

  function SelectDialogHarness(props: { onOuterClose?: () => void }): React.ReactElement {
    const [open, setOpen] = useState(true);
    const [val, setVal] = useState("internal_value_771");
    return h(
      SfDialog,
      {
        open,
        title: "筛选条件",
        onClose: () => {
          setOpen(false);
          props.onOuterClose?.();
        },
      },
      h("input", { "aria-label": "关键词" }),
      h(SfSelect, {
        ariaLabel: "选择伙伴",
        value: val,
        options: [
          { value: "internal_value_771", label: "伙伴甲" },
          { value: "internal_value_772", label: "伙伴乙", hint: "设备在线" },
          { value: "internal_value_773", label: "停用伙伴", disabled: true },
        ],
        onChange: (next: string) => setVal(next),
      }),
      h("button", { type: "button" }, "末尾按钮"),
    );
  }

  it("3. 下拉 portal 带归属 overlay id 且选项不被判逃逸；下拉展开按 Esc 只收下拉不关弹窗；Tab 不再强制锁焦", async () => {
    const onOuterClose = vi.fn();
    render(h(SelectDialogHarness, { onOuterClose }));

    const dialog = screen.getByRole("dialog", { name: "筛选条件" });
    const overlayOwnerRoot = dialog.closest("[data-sf-overlay-id]") as HTMLElement;
    const ownerId = overlayOwnerRoot.getAttribute("data-sf-overlay-id")!;
    expect(ownerId).toBeTruthy();

    const trigger = screen.getByRole("button", { name: "选择伙伴" }) as HTMLButtonElement;
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "ArrowDown", bubbles: true, cancelable: true });

    const listbox = screen.getByRole("listbox");
    const options = within(listbox).getAllByRole("option");
    expect(options.length).toBe(3);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    // No internal value identifiers leaked in visible text.
    expect(listbox.textContent).not.toContain("internal_value_771");
    expect(listbox.textContent).toContain("伙伴甲");

    // Dropdown listbox carries owning dialog's overlay id so focus trap & outside checks include it.
    const listboxOverlayTag = listbox.closest("[data-sf-overlay-id]") as HTMLElement;
    expect(listboxOverlayTag.getAttribute("data-sf-overlay-id")).toBe(ownerId);
    expect(isEventInsideOpenOverlay(options[0]!)).toBe(true);

    // Keyboard ArrowDown skips disabled option and updates aria-activedescendant.
    fireEvent.keyDown(trigger, { key: "ArrowDown", bubbles: true, cancelable: true });
    const activeDesc1 = trigger.getAttribute("aria-activedescendant");
    expect(activeDesc1).toBeTruthy();
    expect(document.getElementById(activeDesc1!)?.textContent).toContain("伙伴乙");

    // Next ArrowDown wraps over disabled index back to first enabled option.
    fireEvent.keyDown(trigger, { key: "ArrowDown", bubbles: true, cancelable: true });
    expect(document.getElementById(trigger.getAttribute("aria-activedescendant")!)?.textContent).toContain("伙伴甲");

    // Escape while dropdown open: closes ONLY dropdown, dialog stays open, focus back on trigger.
    pressKeyOnActive("Escape");
    await flushMicrotasks();
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(screen.getByRole("dialog", { name: "筛选条件" })).toBeTruthy();
    expect(hasOpenModalOverlay()).toBe(true);
    expect(onOuterClose).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(trigger);

    // Reopen dropdown and press Enter to select active option -> closes dropdown, keeps dialog.
    fireEvent.keyDown(trigger, { key: "ArrowDown", bubbles: true, cancelable: true });
    expect(screen.getByRole("listbox")).toBeTruthy();
    fireEvent.keyDown(trigger, { key: "Enter", bubbles: true, cancelable: true });
    await flushMicrotasks();
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(screen.getByRole("dialog", { name: "筛选条件" })).toBeTruthy();
    expect(document.activeElement).toBe(trigger);

    // Reopen and click option directly -> selection works and click inside portal is not outside.
    fireEvent.click(trigger);
    const optionBtns = within(screen.getByRole("listbox")).getAllByRole("option");
    fireEvent.click(optionBtns[1]!);
    await flushMicrotasks();
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(trigger.textContent).toContain("伙伴乙");
    expect(screen.getByRole("dialog", { name: "筛选条件" })).toBeTruthy();

    // Non-blocking dialog: Tab is no longer trapped inside; focus can move to the host/page.
    const entry = getOverlayStack()[0]!;
    const items = collectOverlayFocusables(entry);
    expect(items.length).toBeGreaterThanOrEqual(3);
    const outside = document.createElement("button");
    outside.type = "button";
    outside.textContent = "宿主按钮";
    document.body.appendChild(outside);
    try {
      // Programmatic focus outside the dialog is never yanked back in.
      outside.focus();
      expect(document.activeElement).toBe(outside);
      const outsideTab = fireEvent.keyDown(outside, { key: "Tab", bubbles: true, cancelable: true });
      expect(outsideTab).toBe(true);
      expect(document.activeElement).toBe(outside);

      // Tab at the last/first dialog control is not cancelled and focus is not wrapped by us.
      const lastItem = items[items.length - 1]!;
      lastItem.focus();
      const forwardTab = fireEvent.keyDown(lastItem, { key: "Tab", bubbles: true, cancelable: true });
      expect(forwardTab).toBe(true);
      expect(document.activeElement).toBe(lastItem);

      const firstItem = items[0]!;
      firstItem.focus();
      const backwardTab = fireEvent.keyDown(firstItem, { key: "Tab", shiftKey: true, bubbles: true, cancelable: true });
      expect(backwardTab).toBe(true);
      expect(document.activeElement).toBe(firstItem);
    } finally {
      outside.remove();
    }
  });

  it("searchable 下拉 portal 内的输入框纳入归属弹窗容器，Tab 关闭下拉且焦点仍在弹窗内", async () => {
    render(
      h(SfDialog, { open: true, title: "搜索选择", onClose: () => {} },
        h(SfSelect, {
          ariaLabel: "搜索伙伴",
          searchable: true,
          value: "p1",
          options: [
            { value: "p1", label: "阿明" },
            { value: "p2", label: "小林" },
          ],
          onChange: () => {},
        }),
        h("button", { type: "button" }, "确认选择"),
      ),
    );
    const trigger = screen.getByRole("button", { name: "搜索伙伴" }) as HTMLButtonElement;
    fireEvent.click(trigger);

    const searchInput = screen.getByRole("combobox") as HTMLInputElement;
    expect(document.activeElement).toBe(searchInput);
    expect(isEventInsideOpenOverlay(searchInput)).toBe(true);

    pressKeyOnActive("Tab");
    await flushMicrotasks();
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(screen.getByRole("dialog", { name: "搜索选择" })).toBeTruthy();
    expect(isEventInsideOpenOverlay(document.activeElement)).toBe(true);
  });

  it("防快捷键穿透：弹窗内按键不冒泡到 window 监听或外层 React 容器，useGlobalHotkeys 在 Modal 打开时屏蔽", async () => {
    const windowSpy = vi.fn();
    const parentReactKeySpy = vi.fn();
    window.addEventListener("keydown", windowSpy);

    function HotkeyConsumer(): null {
      useGlobalHotkeys(() => windowSpy("from-hook"));
      return null;
    }

    function Harness(): React.ReactElement {
      const [open, setOpen] = useState(true);
      return h(
        "div",
        { onKeyDown: () => parentReactKeySpy("parent") },
        h(HotkeyConsumer),
        h("button", { type: "button", onClick: () => setOpen(false) }, "外层关闭入口"),
        h(SfDialog, { open, title: "防穿透弹窗", onClose: () => setOpen(false) },
          h("input", { "aria-label": "框内输入" }),
        ),
      );
    }

    try {
      render(h(Harness));
      const input = screen.getByLabelText("框内输入") as HTMLInputElement;
      input.focus();
      fireEvent.keyDown(input, { key: "k", bubbles: true, cancelable: true });
      expect(windowSpy).not.toHaveBeenCalled();
      expect(parentReactKeySpy).not.toHaveBeenCalled();

      // Event aimed at window while modal open: window listener attached before mount sees native event,
      // but `useGlobalHotkeys` guard suppresses hook handler.
      windowSpy.mockClear();
      fireEvent.keyDown(window, { key: "j", bubbles: true, cancelable: true });
      expect(windowSpy).not.toHaveBeenCalledWith("from-hook");

      // Close modal via close button -> modal flag false -> hotkey hook runs again.
      fireEvent.click(screen.getByRole("button", { name: "关闭" }));
      await flushMicrotasks();
      expect(hasOpenModalOverlay()).toBe(false);
      windowSpy.mockClear();
      fireEvent.keyDown(window, { key: "j", bubbles: true, cancelable: true });
      expect(windowSpy).toHaveBeenCalledWith("from-hook");
    } finally {
      window.removeEventListener("keydown", windowSpy);
    }
  });

  it("外部点击双端点判定：dismissOnBackdrop=false 不关；true 时两端都落在弹窗外才关，拖拽滑出与窗控点击被拦截", async () => {
    const onClose = vi.fn();
    const bg = document.createElement("button");
    bg.type = "button";
    bg.textContent = "页面背景";
    const hostControls = document.createElement("div");
    hostControls.setAttribute("data-window-controls", "");
    const wcBtn = document.createElement("button");
    wcBtn.type = "button";
    wcBtn.textContent = "关闭窗口";
    hostControls.appendChild(wcBtn);
    document.body.appendChild(hostControls);
    document.body.appendChild(bg);
    try {
      const { rerender, unmount } = render(
        h(SfDialog, { open: true, title: "表单弹窗", dismissOnBackdrop: false, onClose }, h("input", { "aria-label": "名称框" })),
      );
      fireEvent.pointerDown(bg);
      fireEvent.pointerUp(bg);
      expect(onClose).not.toHaveBeenCalled();
      fireEvent.pointerDown(wcBtn);
      fireEvent.pointerUp(wcBtn);
      expect(onClose).not.toHaveBeenCalled();

      // The old full-screen backdrop element is hidden / non-interactive: clicking it never closes.
      const backdrop = document.querySelector(".sf-dialog-backdrop") as HTMLElement;
      expect(backdrop.getAttribute("aria-hidden")).toBe("true");
      fireEvent.mouseDown(backdrop);
      fireEvent.mouseUp(backdrop);
      expect(onClose).not.toHaveBeenCalled();

      rerender(
        h(SfDialog, { open: true, title: "表单弹窗", dismissOnBackdrop: true, onClose }, h("input", { "aria-label": "名称框" })),
      );
      const input = screen.getByLabelText("名称框");

      // Press inside input, release outside on the page -> no close.
      fireEvent.pointerDown(input);
      fireEvent.pointerUp(bg);
      expect(onClose).not.toHaveBeenCalled();

      // Press outside on the page, release inside panel -> no close.
      fireEvent.pointerDown(bg);
      fireEvent.pointerUp(input);
      expect(onClose).not.toHaveBeenCalled();

      // Window controls are never an outside dismiss target.
      fireEvent.pointerDown(wcBtn);
      fireEvent.pointerUp(wcBtn);
      expect(onClose).not.toHaveBeenCalled();

      // Both press and release outside the panel -> closes with 'backdrop'.
      fireEvent.pointerDown(bg);
      fireEvent.pointerUp(bg);
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(onClose).toHaveBeenCalledWith("backdrop");
      unmount();
    } finally {
      hostControls.remove();
      bg.remove();
    }
  });

  it("非模态 overlay（menu/modal=false）不锁背景 inert 与滚动、hasOpenModalOverlay 为 false，OverlayManager 包装保样式标签", () => {
    const onClose = vi.fn();
    const { unmount } = render(
      h(OverlayRootWrapper, null,
        h("div", null, h("span", null, "宿主前景内容")),
        h(SfDialog, { open: true, kind: "menu", modal: false, title: "轻量浮层", onClose }, "浮层内容"),
      ),
    );
    expect(getOverlayStack().length).toBe(1);
    expect(hasOpenModalOverlay()).toBe(false);
    expect(firstInertBodyChild()).toBeUndefined();
    expect(document.body.style.overflow).toBe("");
    expect(document.body.hasAttribute("data-sf-modal-open")).toBe(false);
    expect(styleTags().length).toBe(1);
    expect(screen.getByRole("dialog", { name: "轻量浮层" }).hasAttribute("aria-modal")).toBe(false);

    unmount();
    expect(getOverlayStack().length).toBe(0);
    expect(styleTags().length).toBe(0);
  });

  it("独立 SfSelect（不在任何弹窗内）按 Esc 只收起下拉并归还焦点到触发按钮", async () => {
    render(
      h(SfSelect, {
        ariaLabel: "独立下拉",
        value: "x",
        options: [
          { value: "x", label: "第一项" },
          { value: "y", label: "第二项" },
        ],
        onChange: () => {},
      }),
    );
    const trigger = screen.getByRole("button", { name: "独立下拉" }) as HTMLButtonElement;
    fireEvent.click(trigger);
    expect(screen.getByRole("listbox")).toBeTruthy();
    expect(document.body.hasAttribute("data-sf-modal-open")).toBe(false);

    pressKeyOnActive("Escape");
    await flushMicrotasks();
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(document.querySelectorAll("[data-sf-portal-root]").length).toBe(0);
    expect(document.activeElement).toBe(trigger);
  });

  it("5. 直接卸载整个组件树后 portal、style 标签、inert、滚动锁与全局键盘监听零残留", async () => {
    const onClose = vi.fn();
    const { unmount } = render(
      h(SfSurfaceScope, { density: "compact", zone: "projects" },
        h("div", null,
          h(SfDialog, { open: true, title: "待清理弹窗", onClose },
            h(SfSelect, {
              ariaLabel: "下拉清理",
              value: "a",
              options: [{ value: "a", label: "选项一" }],
              onChange: () => {},
            }),
          ),
        ),
      ),
    );
    const trigger = screen.getByRole("button", { name: "下拉清理" });
    fireEvent.click(trigger);
    await flushMicrotasks();
    expect(screen.getByRole("listbox")).toBeTruthy();
    expect(hasOpenModalOverlay()).toBe(true);
    expect(styleTags().length).toBe(1);

    unmount();
    await flushMicrotasks();

    expect(getOverlayStack().length).toBe(0);
    expect(hasOpenModalOverlay()).toBe(false);
    expect(document.querySelectorAll('[role="dialog"]').length).toBe(0);
    expect(document.querySelectorAll('[role="listbox"]').length).toBe(0);
    expect(document.querySelectorAll("[data-sf-portal-root]").length).toBe(0);
    expect(styleTags().length).toBe(0);
    expect(document.body.style.overflow).toBe("");
    expect(document.body.querySelector("[inert]")).toBeNull();
    expect(document.body.hasAttribute("data-sf-modal-open")).toBe(false);

    // Old window listeners detached: pressing Escape after unmount never invokes old onClose.
    onClose.mockClear();
    fireEvent.keyDown(window, { key: "Escape", bubbles: true, cancelable: true });
    pressKeyOnActive("Tab");
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe("WP9 SuperfishNavigator, NarrowStack & deep context", () => {
  function DeepLeaf(): React.ReactElement {
    const nav = useSuperfishNavigator();
    return h(
      "div",
      null,
      h("button", { type: "button", onClick: () => nav.navigate({ type: "project", key: "proj_alpha", view: "results", krId: "kr_alpha" }) }, "跳转项目成果"),
      h("button", { type: "button", onClick: () => nav.navigate({ type: "session", sessionId: "sess_alpha", seq: 18 }) }, "打开目标会话"),
    );
  }

  it("4. NavigatorProvider + useSuperfishNavigator 深层组件零 props 透传触发导航回调、deep-link 队列与 NavigatorPort 桥", async () => {
    const port: NavigatorPort = {
      openSession: vi.fn(),
      selectMainPanel: vi.fn(),
      openContent: vi.fn(),
      navigate: vi.fn(),
    };
    const nav = createSuperfishNavigator({ port });
    const seen: SfNavTarget[] = [];
    const unsub = nav.onNavigate((t) => seen.push(t));
    const busEvents: Event[] = [];
    const onBus = (e: Event): void => {
      busEvents.push(e);
    };
    window.addEventListener("sf:navigate", onBus);

    try {
      const { unmount } = render(
        h(NavigatorProvider, { value: nav },
          h(SfSurfaceScope, { density: "compact", zone: "projects" },
            h("div", null, h("div", null, h(DeepLeaf))),
          ),
        ),
      );

      fireEvent.click(screen.getByRole("button", { name: "跳转项目成果" }));
      expect(port.navigate).toHaveBeenCalledTimes(1);
      expect(port.navigate).toHaveBeenCalledWith(
        { type: "project", key: "proj_alpha", view: "results", krId: "kr_alpha" },
        undefined,
      );
      expect(seen.length).toBe(1);
      expect(seen[0]!.type).toBe("project");
      expect(busEvents.length).toBe(1);
      expect((busEvents[0] as CustomEvent).detail).toEqual({ type: "project", key: "proj_alpha", view: "results", krId: "kr_alpha" });

      const pending = getPendingDeepLink("project");
      expect(pending).toEqual({ type: "project", key: "proj_alpha", view: "results", krId: "kr_alpha" });
      ackPendingDeepLink(pending!);
      expect(getPendingDeepLink("project")).toBeUndefined();

      fireEvent.click(screen.getByRole("button", { name: "打开目标会话" }));
      expect(port.openSession).toHaveBeenCalledWith("sess_alpha");
      expect(seen.length).toBe(2);
      expect(seen[1]).toEqual({ type: "session", sessionId: "sess_alpha", seq: 18 });

      unsub();
      unmount();
      nav.dispose();
    } finally {
      window.removeEventListener("sf:navigate", onBus);
    }
  });

  it("NavigatorProvider 直接接收 port 时支持 prefer float / main 外部桥接；无 Provider 时默认实现不崩页面", () => {
    const port: NavigatorPort = {
      openSession: vi.fn(),
      selectMainPanel: vi.fn(),
      openContent: vi.fn(),
      navigate: vi.fn(),
    };

    function Floater(): React.ReactElement {
      const nav = useSuperfishNavigator();
      return h("button", {
        type: "button",
        onClick: () => nav.navigate({ type: "artifact", artifactId: "art_demo_1" }, { prefer: "float" }),
      }, "浮窗打开成果");
    }

    const { unmount } = render(h(NavigatorProvider, { port }, h(Floater)));
    fireEvent.click(screen.getByRole("button", { name: "浮窗打开成果" }));
    expect(port.openContent).toHaveBeenCalledTimes(1);
    expect((port.openContent as ReturnType<typeof vi.fn>).mock.calls[0]![2]).toMatchObject({ destination: "float" });
    unmount();

    // Without NavigatorProvider: deep child gets working default navigator without crashing.
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(() => {
      const { unmount: u2 } = render(h(SfSurfaceScope, { density: "compact", zone: "home" }, h(DeepLeaf)));
      fireEvent.click(screen.getByRole("button", { name: "打开目标会话" }));
      fireEvent.click(screen.getByRole("button", { name: "跳转项目成果" }));
      u2();
    }).not.toThrow();
    clearDeepLinkQueue();
  });

  it("NarrowStack push 详情后卸载根视图（不用 display:none 藏按钮），返回栏恢复根列表", () => {
    function ContextChild(props: { label: string }): React.ReactElement {
      const ctx = useNarrowStack();
      return h("button", {
        type: "button",
        onClick: () => ctx.push({ key: "detail-1", title: "交付详情", node: h("div", null, "详情正文") }),
      }, props.label);
    }

    render(
      h(NarrowStack, {
        root: h("div", null, h("span", null, "根视图文本"), h(ContextChild, { label: "点我进入详情" })),
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "点我进入详情" }));
    expect(screen.getByText("详情正文")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "点我进入详情" })).toBeNull();
    expect(screen.queryByText("根视图文本")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "返回上一视图" }));
    expect(screen.getByRole("button", { name: "点我进入详情" })).toBeTruthy();
    expect(screen.queryByText("详情正文")).toBeNull();
  });
});
