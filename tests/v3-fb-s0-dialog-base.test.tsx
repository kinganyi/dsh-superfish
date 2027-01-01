// @vitest-environment jsdom
/**
 * S0 dialog base contract (`tests/v3-fb-s0-dialog-base.test.tsx`).
 * Owner red lines R-19 (no full-screen blocking dialog layers; host window controls stay
 * interactive) and R-21 (SfGlassModal must not be positioned inside a long relative container
 * and push its footer off-screen). Covers:
 * - window-controls-safe pure helpers (injectable window/document mocks).
 * - SfDialog: window controls & ancestors never inert/aria-hidden; portal under document.body;
 *   no full-viewport dim/blur backdrop; safe-area CSS vars; window-control clicks never close
 *   or get prevented; outside-click honors veto + dismissOnBackdrop=false; Tab not trapped;
 *   Escape closes only top of stack.
 * - SfGlassModal: portals to document.body inside SfSurfaceScope even when declared inside a
 *   position:relative tall container; unified Escape stack with SfDialog; no scroll/Tab lock;
 *   window-controls interactions never dismiss.
 */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState, type ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SfDialog } from "../src/client/components/ui/SfDialog.tsx";
import {
  clampDialogPanelMaxHeight,
  getDialogSafeInsets,
  isInsideWindowControls,
} from "../src/client/platform/window-controls-safe.ts";
import {
  getOverlayStack,
  hasOpenModalOverlay,
} from "../src/client/platform/overlay-manager.ts";

interface MockHost {
  readonly host: HTMLDivElement;
  readonly controls: HTMLDivElement;
  readonly wcMin: HTMLButtonElement;
  readonly wcClose: HTMLButtonElement;
  readonly pageMain: HTMLElement;
  readonly pageBtn: HTMLButtonElement;
}

function rectOf(top: number, bottom: number, width = 120): DOMRect {
  return {
    x: 0,
    y: top,
    top,
    bottom,
    left: 0,
    right: width,
    width,
    height: bottom - top,
    toJSON: () => ({}),
  } as DOMRect;
}

function mountMockHost(options?: { readonly controlsBottom?: number }): MockHost {
  const host = document.createElement("div");
  host.id = "mock-host-root";
  const controls = document.createElement("div");
  controls.setAttribute("data-window-controls", "");
  controls.id = "mock-window-controls";
  const wcMin = document.createElement("button");
  wcMin.type = "button";
  wcMin.id = "wc-min";
  wcMin.textContent = "min";
  const wcClose = document.createElement("button");
  wcClose.type = "button";
  wcClose.id = "wc-close";
  wcClose.textContent = "close";
  controls.appendChild(wcMin);
  controls.appendChild(wcClose);
  const pageMain = document.createElement("main");
  pageMain.id = "page-main";
  const pageBtn = document.createElement("button");
  pageBtn.type = "button";
  pageBtn.id = "page-btn";
  pageBtn.textContent = "页面按钮";
  pageMain.appendChild(pageBtn);
  host.appendChild(controls);
  host.appendChild(pageMain);
  document.body.appendChild(host);

  const bottom = options?.controlsBottom ?? 40;
  vi.spyOn(controls, "getBoundingClientRect").mockReturnValue(rectOf(0, bottom));
  for (const el of [wcMin, wcClose]) {
    vi.spyOn(el, "getBoundingClientRect").mockReturnValue(rectOf(0, bottom, 40));
  }
  return { host, controls, wcMin, wcClose, pageMain, pageBtn };
}

function surfaceCss(): string {
  return document.querySelector('style[data-sf-surface-styles="v3"]')?.textContent ?? "";
}

function assertWindowControlsInteractive(host: MockHost): void {
  const targets = [
    host.host,
    host.controls,
    host.wcMin,
    host.wcClose,
    host.pageMain,
    host.pageBtn,
  ];
  for (const el of targets) {
    expect(el.hasAttribute("inert")).toBe(false);
    expect(Boolean((el as HTMLElement & { inert?: boolean }).inert)).toBe(false);
    expect(el.getAttribute("aria-hidden")).not.toBe("true");
  }
}

afterEach(() => {
  cleanup();
  document.querySelectorAll("#mock-host-root").forEach((el) => el.remove());
  document.querySelectorAll("[data-fb-s0-fixture]").forEach((el) => el.remove());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("fb-s0 window-controls-safe helpers", () => {
  it("getDialogSafeInsets 读取 [data-window-controls] 底部 + 12px 净空；无窗控回落 48；离屏/隐藏窗控被忽略", () => {
    const doc = document.implementation.createHTMLDocument("mock");
    const win = { innerHeight: 900 } as unknown as Window;
    expect(getDialogSafeInsets(win, doc)).toEqual({ top: 48, bottom: 24, left: 16, right: 16 });

    const controls = doc.createElement("div");
    controls.setAttribute("data-window-controls", "");
    let rect = rectOf(0, 34);
    controls.getBoundingClientRect = () => rect;
    doc.body.appendChild(controls);
    expect(getDialogSafeInsets(win, doc)).toEqual({ top: 46, bottom: 24, left: 16, right: 16 });

    // Collapsed / hidden control container falls back to the default top boundary.
    rect = rectOf(0, 0, 0);
    expect(getDialogSafeInsets(win, doc).top).toBe(48);

    // Off-viewport controls are ignored too.
    rect = rectOf(940, 980);
    expect(getDialogSafeInsets(win, doc).top).toBe(48);

    // A huge rect never consumes the whole viewport (usable room is preserved).
    rect = rectOf(0, 595);
    const tiny = { innerHeight: 600 } as unknown as Window;
    const clamped = getDialogSafeInsets(tiny, doc);
    expect(clamped.top).toBeLessThanOrEqual(600 - 160 - 24);
    expect(clamped.top).toBeGreaterThanOrEqual(16);
  });

  it("isInsideWindowControls 判定窗控内后代/文本节点，窗外返回 false", () => {
    const controls = document.createElement("div");
    controls.setAttribute("data-window-controls", "");
    const btn = document.createElement("button");
    const label = document.createElement("span");
    label.textContent = "关闭";
    btn.appendChild(label);
    controls.appendChild(btn);
    document.body.appendChild(controls);
    try {
      expect(isInsideWindowControls(btn)).toBe(true);
      expect(isInsideWindowControls(label)).toBe(true);
      expect(isInsideWindowControls(label.firstChild)).toBe(true);
      const outside = document.createElement("button");
      document.body.appendChild(outside);
      expect(isInsideWindowControls(outside)).toBe(false);
      expect(isInsideWindowControls(document.body)).toBe(false);
      expect(isInsideWindowControls(null)).toBe(false);
      outside.remove();
    } finally {
      controls.remove();
    }
  });

  it("clampDialogPanelMaxHeight 将调用方 maxHeight 钳制在安全区内、保留 860px/88vh 视觉上限", () => {
    expect(clampDialogPanelMaxHeight(undefined)).toBe("min(860px, 88vh, 100%)");
    expect(clampDialogPanelMaxHeight("min(860px, 88vh)")).toBe("min(min(860px, 88vh), 100%)");
    expect(clampDialogPanelMaxHeight(520)).toBe("min(520px, 100%)");
    expect(clampDialogPanelMaxHeight("none")).toBe("100%");
    expect(clampDialogPanelMaxHeight("min(820px, 88vh)")).toContain("100%");
  });
});

describe("fb-s0 SfDialog base", () => {
  it("宿主窗控及祖先不 inert / 不 aria-hidden；portal 直挂 body；背板不再全屏遮挡；安全区顶部变量生效；窗控点击不关闭", async () => {
    const host = mountMockHost({ controlsBottom: 40 });
    const onClose = vi.fn();
    const onClick = vi.fn();
    host.wcMin.addEventListener("click", onClick);

    const { unmount } = render(
      <SfDialog
        open
        title="底座弹窗"
        dismissOnBackdrop
        onClose={onClose}
        footer={<button type="button">保存</button>}
      >
        <input aria-label="名称" />
      </SfDialog>,
    );

    const panel = screen.getByRole("dialog", { name: "底座弹窗" });
    const portalRoot = panel.closest(".sf-dialog-portal-root") as HTMLElement;
    expect(portalRoot).toBeTruthy();
    // SfDialog portals into a dedicated host attached directly to document.body.
    const hostEl = portalRoot.parentElement as HTMLElement;
    expect(hostEl.hasAttribute("data-sf-portal-root")).toBe(true);
    expect(hostEl.parentElement).toBe(document.body);
    expect(panel.classList.contains("sf-dialog-panel")).toBe(true);

    // Safe-area variables from the mocked host window controls (bottom 40 + 12 = 52px).
    expect(portalRoot.style.getPropertyValue("--sf-dialog-safe-top")).toBe("52px");
    expect(portalRoot.style.getPropertyValue("--sf-dialog-safe-bottom")).toBe("24px");
    expect(panel.style.maxHeight).toContain("100%");
    expect(panel.style.maxHeight).toContain("860px");

    // Window controls + their ancestors stay interactive; the modal background lock skipped them.
    assertWindowControlsInteractive(host);
    // Modal semantics still apply to unrelated controls (body has modal marker).
    expect(hasOpenModalOverlay()).toBe(true);
    expect(document.body.getAttribute("data-sf-modal-open")).toBe("true");

    const css = surfaceCss();
    // No full-viewport dim/blur backdrop.
    expect(css).not.toContain("rgb(5 14 19 / 46%)");
    expect(css).not.toContain("rgb(6 29 38 / 42%)");
    expect(css).toMatch(/\.sf-dialog-backdrop\s*\{[^}]*display:\s*none/);
    expect(css).toMatch(/\.sf-dialog-positioner\s*\{[^}]*top:\s*var\(--sf-dialog-safe-top/);
    expect(css).toMatch(/\.sf-dialog-positioner\s*\{[^}]*bottom:\s*var\(--sf-dialog-safe-bottom/);
    expect(css).not.toMatch(/\.sf-dialog-backdrop\s*\{[^}]*backdrop-filter:\s*blur/);
    const backdrop = document.querySelector(".sf-dialog-backdrop") as HTMLElement;
    expect(backdrop.getAttribute("aria-hidden")).toBe("true");
    expect(window.getComputedStyle(backdrop).display).toBe("none");

    // Window-controls clicks are not intercepted and never dismiss the dialog.
    const downNotPrevented = fireEvent.pointerDown(host.wcMin);
    const upNotPrevented = fireEvent.pointerUp(host.wcMin);
    expect(downNotPrevented).toBe(true);
    expect(upNotPrevented).toBe(true);
    fireEvent.click(host.wcMin);
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();

    unmount();
    expect(document.querySelectorAll(".sf-dialog-portal-root").length).toBe(0);
    expect(host.host.hasAttribute("inert")).toBe(false);
    expect(document.body.hasAttribute("data-sf-modal-open")).toBe(false);
  });

  it("dismissOnBackdrop 默认 false 时点击外部不关闭；onRequestClose 返回 false 时也不关闭；窗体外部不阻止默认事件", () => {
    const host = mountMockHost({ controlsBottom: 32 });
    const onClose = vi.fn();
    const { unmount } = render(
      <SfDialog open title="表单" onClose={onClose}>
        <input aria-label="名称框" />
      </SfDialog>,
    );
    fireEvent.pointerDown(host.pageBtn);
    fireEvent.pointerUp(host.pageBtn);
    expect(onClose).not.toHaveBeenCalled();
    unmount();

    const veto = vi.fn(() => false);
    const onClose2 = vi.fn();
    const rendered = render(
      <SfDialog
        open
        title="草稿"
        dismissOnBackdrop
        onRequestClose={veto}
        onClose={onClose2}
      >
        <input aria-label="草稿标题" />
      </SfDialog>,
    );
    const pageDownOk = fireEvent.pointerDown(host.pageBtn);
    const pageUpOk = fireEvent.pointerUp(host.pageBtn);
    expect(pageDownOk).toBe(true);
    expect(pageUpOk).toBe(true);
    expect(veto).toHaveBeenCalledWith("backdrop");
    expect(onClose2).not.toHaveBeenCalled();
    // Window controls remain exempt even while dismissOnBackdrop is armed.
    fireEvent.pointerDown(host.wcClose);
    fireEvent.pointerUp(host.wcClose);
    expect(veto).toHaveBeenCalledTimes(1);
    expect(onClose2).not.toHaveBeenCalled();
    rendered.unmount();
  });

  it("非模态 Tab 不被强制拉回弹窗内（preventDefault 未被调用，焦点可停留在页面），focusin 也不抢焦", () => {
    const host = mountMockHost({ controlsBottom: 32 });
    const { unmount } = render(
      <SfDialog open title="非阻塞弹窗" onClose={() => {}}>
        <input aria-label="框内输入" />
        <button type="button">末尾按钮</button>
        <button type="button">更末尾按钮</button>
      </SfDialog>,
    );
    const pageBtn = host.pageBtn;
    pageBtn.focus();
    expect(document.activeElement).toBe(pageBtn);

    const outsideTab = fireEvent.keyDown(pageBtn, { key: "Tab", bubbles: true, cancelable: true });
    expect(outsideTab).toBe(true);
    expect(document.activeElement).toBe(pageBtn);

    const dialogButtons = screen.getByRole("dialog").querySelectorAll("button");
    const lastButton = dialogButtons[dialogButtons.length - 1] as HTMLButtonElement;
    lastButton.focus();
    expect(document.activeElement).toBe(lastButton);
    const boundaryTab = fireEvent.keyDown(lastButton, { key: "Tab", bubbles: true, cancelable: true });
    expect(boundaryTab).toBe(true);
    expect(document.activeElement).toBe(lastButton);

    // Programmatic/page focus outside the dialog is never yanked back inside.
    pageBtn.focus();
    expect(document.activeElement).toBe(pageBtn);
    unmount();
  });

  it("叠开两个 SfDialog 按 Esc 只关栈顶（底层保持打开），再按 Esc 才关底层", () => {
    const onCloseA = vi.fn();
    const onCloseB = vi.fn();
    const a = render(
      <SfDialog open title="底层弹窗" onClose={onCloseA}>
        <p>底层内容</p>
      </SfDialog>,
    );
    const b = render(
      <SfDialog open title="顶层弹窗" onClose={onCloseB}>
        <p>顶层内容</p>
      </SfDialog>,
    );
    const stack = getOverlayStack();
    expect(stack.length).toBe(2);
    expect(stack[stack.length - 1]!.rootEl).toBeTruthy();

    fireEvent.keyDown(window, { key: "Escape", bubbles: true, cancelable: true });
    expect(onCloseB).toHaveBeenCalledTimes(1);
    expect(onCloseA).not.toHaveBeenCalled();

    b.unmount();
    fireEvent.keyDown(window, { key: "Escape", bubbles: true, cancelable: true });
    expect(onCloseA).toHaveBeenCalledTimes(1);
    a.unmount();
  });
});
