// @vitest-environment jsdom
/**
 * 一级异构盲审 A（blind-fb-a）阻断项修复回归 + 分派给本写者的盲审 B YELLOW 回归：
 * - ORANGE-1：SfGlassModal 内 ConfirmPopover / SfInlineEdit 的局部 Escape 优先，父弹窗不误关；普通区域 Esc 仍关栈顶。
 * - ORANGE-2/3：CommandPalette / ProvenanceDrawer 接入统一 SfDialog / OverlayManager 单栈：
 *   portal 标记齐全、栈式 z-index、可见面板不被 inert 锁死、一次外部点击只关一层且不穿透底层按钮。
 * - SfDialog modal:false 外部点击防穿透（一次性 click 捕获拦截）；窗控按钮永不被拦截。
 * - YELLOW-2：ForwardDialogHost 引用计数 / 单份 Host DOM（清理游离残留）。
 * - YELLOW-3/4：SessionForwardDialog 展开下拉刷新宿主快照；搜索框 combobox 语义。
 * - YELLOW-B-06：saveAvatar 写入前白名单校验。
 * - YELLOW-B-07：查看其他会话时「提示词」成功文案如实披露目标会话与主窗切换。
 * - YELLOW-B-09：窄容器下职能二级顶栏保持单行（不折行）。
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState, type ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SfDialog } from "../src/client/components/ui/SfDialog.tsx";
import { SfConfirmAction, SfInlineEdit } from "../src/client/components/Primitives.tsx";
import { ProvenanceDrawer } from "../src/client/components/ProvenanceDrawer.tsx";
import { SessionForwardDialog } from "../src/client/forward/SessionForwardDialog.tsx";
import {
  SELECTION_FORWARD_HOST_SELECTOR,
  disposeSelectionForwardHost,
  ensureSelectionForwardHostMounted,
} from "../src/client/forward/ForwardDialogHost.tsx";
import { closeSelectionForward } from "../src/client/forward/selectionForwardBus.ts";
import { setForwardHostSessionContext } from "../src/client/forward/hostSessionSnapshot.ts";
import { setActiveHostDraftWriter, type HostDraftWriter } from "../src/client/forward/hostDraftWriter.ts";
import { readAvatar, saveAvatar, type AvatarChoice } from "../src/client/pages/bots/avatar.ts";
import { MaterialsPane } from "../src/client/sidebar-rail/materials-workbench.tsx";
import type { SidebarRailState } from "../src/client/sidebar-rail/state.ts";
import { galleryStyle } from "../src/client/stage-n1/partner-bot/galleryStyle.ts";
import { getOverlayStack, hasOpenModalOverlay } from "../src/client/platform/overlay-manager.ts";

class StubResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
class StubIntersectionObserver {
  readonly root = null;
  readonly rootMargin = "";
  readonly thresholds: readonly number[] = [];
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
  takeRecords(): never[] {
    return [];
  }
}

class MemStorage {
  private readonly map = new Map<string, string>();
  get length(): number {
    return this.map.size;
  }
  clear(): void {
    this.map.clear();
  }
  getItem(key: string): string | null {
    return this.map.has(key) ? this.map.get(key)! : null;
  }
  key(index: number): string | null {
    return Array.from(this.map.keys())[index] ?? null;
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  setItem(key: string, value: string): void {
    this.map.set(key, String(value));
  }
}

function stubPopoverRect(): void {
  const box = {
    x: 100, y: 100, width: 140, height: 32, top: 100, bottom: 132, left: 100, right: 240,
    toJSON: () => ({}),
  } as DOMRect;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(box);
}

afterEach(() => {
  cleanup();
  disposeSelectionForwardHost();
  closeSelectionForward();
  setActiveHostDraftWriter(null);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("ORANGE-1 局部 Escape 优先：ConfirmPopover / SfInlineEdit 不误关父 SfDialog", () => {
  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", StubResizeObserver);
    vi.stubGlobal("IntersectionObserver", StubIntersectionObserver);
    stubPopoverRect();
  });

  it("ConfirmPopover 打开时 Esc 只收起确认气泡（preventDefault + 移除 popover），父弹窗 onClose 为 0；普通区域 Esc 仍关栈顶", () => {
    const onConfirm = vi.fn(async () => {});
    const onClose = vi.fn();
    render(
      <SfDialog open title="权限编辑" onClose={() => onClose()}>
        <button type="button">普通区域按钮</button>
        <SfConfirmAction label="删除权限" confirmLabel="确认删除" onConfirm={onConfirm} />
      </SfDialog>,
    );
    const trigger = screen.getByRole("button", { name: "删除权限" });
    fireEvent.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    const popover = document.querySelector(".sf-confirm-wrap") as HTMLElement | null;
    expect(popover).toBeTruthy();
    expect(popover!.hasAttribute("popover")).toBe(true);
    expect(popover!.hasAttribute("data-sf-local-escape")).toBe(true);
    // 触发器在气泡打开期间也带本地豁免标记（焦点落回触发器时 Esc 仍归气泡）。
    expect(trigger.hasAttribute("data-sf-local-escape")).toBe(true);

    // jsdom treats `<span popover="manual">` without top-layer showPopover() as hidden to role
    // queries; query the real panel DOM like the O-5 integration tests do.
    const cancel = popover!.querySelector("button") as HTMLButtonElement;
    expect(cancel.textContent).toBe("取消");
    expect(document.activeElement).toBe(cancel);
    const escNotPreventedBeforeHandler = fireEvent.keyDown(cancel, { key: "Escape", bubbles: true, cancelable: true });
    // ConfirmPopover 的 document capture 处理器已 preventDefault（返回 false 代表 defaultPrevented=true）。
    expect(escNotPreventedBeforeHandler).toBe(false);
    expect(document.querySelector(".sf-confirm-wrap")).toBeNull();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(trigger.hasAttribute("data-sf-local-escape")).toBe(false);
    expect(onClose).not.toHaveBeenCalled();
    expect(onConfirm).not.toHaveBeenCalled();

    // 气泡关闭后，普通区域按 Esc 仍走 OverlayManager 栈顶关闭。
    fireEvent.keyDown(screen.getByRole("button", { name: "普通区域按钮" }), { key: "Escape", bubbles: true, cancelable: true });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("ConfirmPopover 打开但焦点在触发器上时 Esc 也归气泡（不依赖 top.rootEl.contains）；再次 Esc 才关父弹窗", () => {
    const onClose = vi.fn();
    render(
      <SfDialog open title="权限编辑" onClose={() => onClose()}>
        <SfConfirmAction label="接管权限" confirmLabel="确认接管" onConfirm={vi.fn()} />
      </SfDialog>,
    );
    const trigger = screen.getByRole("button", { name: "接管权限" });
    fireEvent.click(trigger);
    expect(document.querySelector(".sf-confirm-wrap")).toBeTruthy();
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "Escape", bubbles: true, cancelable: true });
    expect(document.querySelector(".sf-confirm-wrap")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    // 触发器已无本地豁免：在它上面再按 Esc 关栈顶弹窗。
    fireEvent.keyDown(trigger, { key: "Escape", bubbles: true, cancelable: true });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("SfInlineEdit 编辑中 Esc 取消并退出编辑态（preventDefault），父 SfDialog 不关闭", () => {
    const commit = vi.fn();
    const onClose = vi.fn();
    render(
      <SfDialog open title="项目设置" onClose={() => onClose()}>
        <button type="button">普通区域</button>
        <SfInlineEdit value="旧名称" onCommit={commit} />
      </SfDialog>,
    );
    fireEvent.click(screen.getByRole("button", { name: "旧名称" }));
    const input = document.querySelector(".sf-dialog-panel input.sf-input") as HTMLInputElement | null;
    expect(input).toBeTruthy();
    expect(input!.hasAttribute("data-sf-local-escape")).toBe(true);
    fireEvent.change(input!, { target: { value: "新名称" } });
    const notPrevented = fireEvent.keyDown(input!, { key: "Escape", bubbles: true, cancelable: true });
    expect(notPrevented).toBe(false);
    expect(document.querySelector(".sf-dialog-panel input.sf-input")).toBeNull();
    expect(screen.getByRole("button", { name: "旧名称" })).toBeTruthy();
    expect(commit).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(screen.getByRole("button", { name: "普通区域" }), { key: "Escape", bubbles: true, cancelable: true });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("ORANGE-2/3 ProvenanceDrawer 统一 SfDialog 单栈", () => {
  it("ProvenanceDrawer：统一底座栈注册、关闭/显示 ID 按钮保留、外部点击不穿透；来源跳转后返回上一级可用", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const graph = {
        root: { kind: "memory", id: "m-root", title: "根记忆", excerpt: "根摘要" },
        hop1: [{ rel: "derived_from", direction: "upstream", node: { kind: "memory", id: "m-prev", title: "上游记忆", excerpt: "上游摘要" } }],
        hop2: [],
      };
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ ok: true, data: graph }),
      } as unknown as Response;
    });
    vi.stubGlobal("fetch", fetchMock);
    const pageClick = vi.fn();
    const onClose = vi.fn();
    const onNavigate = vi.fn();
    function Harness(): ReactElement {
      const [target, setTarget] = useState<{ readonly kind: string; readonly id: string } | null>({ kind: "memory", id: "m-root" });
      return (
        <div>
          <button type="button" data-testid="page-btn" onClick={pageClick}>底层按钮</button>
          <ProvenanceDrawer
            target={target}
            onNavigate={onNavigate}
            onClose={() => { onClose(); setTarget(null); }}
          />
        </div>
      );
    }
    render(<Harness />);
    await waitFor(() => expect(screen.getByText("上游记忆")).toBeTruthy());
    expect(getOverlayStack().length).toBe(1);
    const closeBtn = screen.getByRole("button", { name: "关闭" });
    expect(closeBtn.querySelector("svg")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "关闭" }).length).toBe(1);
    const panel = closeBtn.closest(".sf-dialog-panel") as HTMLElement;
    expect(panel).toBeTruthy();
    const portalRoot = panel.closest(".sf-dialog-portal-root") as HTMLElement;
    expect(portalRoot.hasAttribute("data-sf-overlay-id")).toBe(true);
    expect(portalRoot.parentElement?.hasAttribute("data-sf-portal-root")).toBe(true);
    expect(panel.closest("[inert]")).toBeNull();

    // 显示 ID 切换正常。
    const techBtn = screen.getByRole("button", { name: "显示 ID" });
    fireEvent.click(techBtn);
    expect(screen.getByRole("button", { name: "隐藏 ID" })).toBeTruthy();
    expect(screen.getByText("memory:m-root")).toBeTruthy();

    // 点击上游来源 → trail 入栈出现「返回上一级」。
    fireEvent.click(screen.getByRole("button", { name: /上游记忆/ }));
    expect(onNavigate).toHaveBeenCalledWith("memory", "m-prev");
    const backBtn = screen.getByRole("button", { name: "返回上一级" });
    fireEvent.click(backBtn);
    expect(onNavigate).toHaveBeenLastCalledWith("memory", "m-root");
    expect(screen.queryByRole("button", { name: "返回上一级" })).toBeNull();

    // 外部点击：只关 ProvenanceDrawer，底层按钮不激活。
    const pageBtn = screen.getByTestId("page-btn");
    fireEvent.pointerDown(pageBtn);
    fireEvent.mouseDown(pageBtn);
    fireEvent.pointerUp(pageBtn);
    fireEvent.mouseUp(pageBtn);
    fireEvent.click(pageBtn);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(pageClick).not.toHaveBeenCalled();
    expect(getOverlayStack().length).toBe(0);
  });
});

describe("SfDialog 外部点击防穿透（modal=false）与窗控豁免", () => {
  it("非模态 dismissOnBackdrop：点底层按钮位置关闭弹窗且底层 onClick 不触发；窗控按钮照常直达、不误关", () => {
    const pageClick = vi.fn();
    const onClose = vi.fn();
    const wcClick = vi.fn();
    const controls = document.createElement("div");
    controls.setAttribute("data-window-controls", "");
    const wcBtn = document.createElement("button");
    wcBtn.type = "button";
    wcBtn.textContent = "最小化窗口";
    wcBtn.addEventListener("click", wcClick);
    controls.appendChild(wcBtn);
    document.body.appendChild(controls);
    try {
      render(
        <div>
          <button type="button" onClick={pageClick}>底层页面按钮</button>
          <SfDialog open title="非模态浮层" modal={false} dismissOnBackdrop onClose={onClose}>
            <p>浮层内容</p>
          </SfDialog>
        </div>,
      );
      // 弹窗打开时非模态不锁背景。
      expect(screen.getByRole("button", { name: "底层页面按钮" }).closest("[inert]")).toBeNull();

      // 窗控按钮：不触发关闭、不拦截 click。
      expect(fireEvent.pointerDown(wcBtn)).toBe(true);
      expect(fireEvent.pointerUp(wcBtn)).toBe(true);
      expect(fireEvent.click(wcBtn)).toBe(true);
      expect(onClose).not.toHaveBeenCalled();
      expect(wcClick).toHaveBeenCalledTimes(1);

      // 点底层按钮位置：只关闭浮层，不激活底层按钮。
      const pageBtn = screen.getByRole("button", { name: "底层页面按钮" });
      fireEvent.pointerDown(pageBtn);
      fireEvent.mouseDown(pageBtn);
      fireEvent.pointerUp(pageBtn);
      fireEvent.mouseUp(pageBtn);
      const clickNotPrevented = fireEvent.click(pageBtn);
      expect(clickNotPrevented).toBe(false);
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(onClose).toHaveBeenCalledWith("backdrop");
      expect(pageClick).not.toHaveBeenCalled();
    } finally {
      controls.remove();
    }
  });
});

describe("YELLOW-2 ForwardDialogHost 引用计数与单份 Host DOM", () => {
  it("重复 ensure 只挂一个宿主；引用归零前不卸载，归零才卸载并清理单例；dispose 幂等", () => {
    let d1!: () => void;
    let d2!: () => void;
    act(() => {
      d1 = ensureSelectionForwardHostMounted();
      d2 = ensureSelectionForwardHostMounted();
    });
    expect(document.querySelectorAll(SELECTION_FORWARD_HOST_SELECTOR).length).toBe(1);
    act(() => { d1(); });
    expect(document.querySelectorAll(SELECTION_FORWARD_HOST_SELECTOR).length).toBe(1);
    act(() => { d1(); });
    expect(document.querySelectorAll(SELECTION_FORWARD_HOST_SELECTOR).length).toBe(1);
    act(() => { d2(); });
    expect(document.querySelectorAll(SELECTION_FORWARD_HOST_SELECTOR).length).toBe(0);

    let d3!: () => void;
    act(() => { d3 = ensureSelectionForwardHostMounted(); });
    expect(document.querySelectorAll(SELECTION_FORWARD_HOST_SELECTOR).length).toBe(1);
    act(() => { d3(); });
    expect(document.querySelectorAll(SELECTION_FORWARD_HOST_SELECTOR).length).toBe(0);
  });

  it("挂载时清理游离残留的旧容器，保证 body 下只有一份 Host DOM", () => {
    const orphan = document.createElement("div");
    orphan.setAttribute("data-sf-selection-forward-host", "");
    orphan.setAttribute("data-orphan", "1");
    document.body.appendChild(orphan);
    let dispose!: () => void;
    act(() => { dispose = ensureSelectionForwardHostMounted(); });
    expect(orphan.isConnected).toBe(false);
    const hosts = document.querySelectorAll(SELECTION_FORWARD_HOST_SELECTOR);
    expect(hosts.length).toBe(1);
    expect(hosts[0]).not.toBe(orphan);
    act(() => { dispose(); });
    expect(document.querySelectorAll(SELECTION_FORWARD_HOST_SELECTOR).length).toBe(0);
  });
});

describe("YELLOW-3/4 SessionForwardDialog 展开下拉刷新宿主快照 + combobox 语义", () => {
  const ROWS = [
    { sessionId: "sess-self", sessionUid: "u-self", host: "dsh", title: "当前会话", status: "active" },
    { sessionId: "sess-a", sessionUid: "u-a", host: "dsh", title: "会话甲", status: "active", lastSeenAt: "2026-12-28T10:00:00.000Z" },
    { sessionId: "sess-b", sessionUid: "u-b", host: "dsh", title: "会话乙", status: "active", lastSeenAt: "2026-12-28T09:00:00.000Z" },
  ];
  const fetchImpl = vi.fn(async () => ({
    ok: true,
    status: 200,
    json: async () => ({ ok: true, data: ROWS }),
  })) as unknown as typeof fetch;

  it("弹窗久开期间宿主新归档的会话，在下一次展开下拉时被过滤掉；搜索框 role=combobox + aria-autocomplete=list", async () => {
    let archived: string[] = [];
    const sessionsSnap = {
      phase: "ready",
      ids: ["sess-a", "sess-b"],
      byId: {
        "sess-a": { id: "sess-a", title: "会话甲", blank: false },
        "sess-b": { id: "sess-b", title: "会话乙", blank: false },
      },
    };
    const disposeCtx = setForwardHostSessionContext({
      get(name: string) {
        if (name === "workspaces") return { list: { getSnapshot: () => ({ archivedSessionIds: archived }) } };
        if (name === "sessions") return { list: { getSnapshot: () => sessionsSnap } };
        return undefined;
      },
    });
    const itemIds = (): string[] =>
      Array.from(document.querySelectorAll('[data-testid="session-forward-item"]')).map((n) => n.getAttribute("data-session-id") ?? "");
    try {
      render(
        <SessionForwardDialog
          open
          selectedText="要转发的原文"
          sourceLabel="当前会话选段"
          currentHostSessionId="sess-self"
          fetchImpl={fetchImpl}
          onClose={() => {}}
        />,
      );
      await waitFor(() => expect(itemIds()).toEqual(["sess-a", "sess-b"]));
      const trigger = screen.getByTestId("session-forward-trigger");
      fireEvent.click(trigger);
      const search = screen.getByTestId("session-forward-search");
      expect(search.getAttribute("role")).toBe("combobox");
      expect(search.getAttribute("aria-autocomplete")).toBe("list");
      expect(search.getAttribute("aria-controls")).toBeTruthy();
      expect(search.getAttribute("aria-expanded")).toBe("true");
      expect(screen.getByRole("listbox", { name: "目标会话" })).toBeTruthy();
      expect(itemIds()).toEqual(["sess-a", "sess-b"]);

      // 收起下拉后，弹窗继续开着；宿主新归档了 sess-b。
      fireEvent.click(trigger);
      await waitFor(() => expect(screen.getByTestId("session-forward-dropdown").hasAttribute("hidden")).toBe(true));
      archived = ["sess-b"];
      // 下一次展开下拉 → 重新读取快照 → 归档会话被过滤。
      fireEvent.click(trigger);
      await waitFor(() => expect(itemIds()).toEqual(["sess-a"]));
    } finally {
      disposeCtx();
    }
  });
});

describe("YELLOW-B-06 saveAvatar 写入前白名单校验", () => {
  beforeEach(() => {
    // Node 26's experimental localStorage getter shadows jsdom's and is undefined without
    // --localstorage-file, so avatar persistence needs a Storage stub (same as s5 partner tests).
    vi.stubGlobal("localStorage", new MemStorage());
  });

  it("非法值/超长 data URI/非法数字被拒绝且不写入 localStorage，返回错误文案", () => {
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    const invalid: AvatarChoice[] = [
      "suit:9:9:9",
      "suit:1:2:3 ",
      "javascript:alert(1)",
      "data:image/svg+xml;base64,AAAA",
      `data:image/webp;base64,${"A".repeat(240_001)}`,
      15,
      -1,
      1.5,
      Number.NaN,
    ];
    for (const value of invalid) {
      const message = saveAvatar("bad-bot", value);
      expect(typeof message).toBe("string");
      expect(message && message.length > 0).toBe(true);
      expect(localStorage.getItem("dsh-superfish:avatar:v1:bad-bot")).toBeNull();
    }
    expect(setItem).not.toHaveBeenCalled();
  });

  it("合法值（0..14 数字 / suit:... / ≤240000 的 webp|png data URI / null）正常写入并可回读", () => {
    expect(saveAvatar("ok-bot", 3)).toBeNull();
    expect(readAvatar("ok-bot")).toBe(3);
    expect(saveAvatar("ok-bot", "suit:2:3:1")).toBeNull();
    expect(readAvatar("ok-bot")).toBe("suit:2:3:1");
    const uri = "data:image/webp;base64,AAAA";
    expect(saveAvatar("ok-bot", uri)).toBeNull();
    expect(readAvatar("ok-bot")).toBe(uri);
    expect(saveAvatar("ok-bot", null)).toBeNull();
    expect(localStorage.getItem("dsh-superfish:avatar:v1:ok-bot")).toBeNull();
  });
});

describe("YELLOW-B-07 查看其他会话时「提示词」成功文案如实披露目标与主窗切换", () => {
  function makeState(sessionTitle: string): SidebarRailState {
    return {
      sessionUid: "s1",
      viewTab: "materials",
      context: {
        sessionUid: "s1",
        hostSessionId: "h1",
        sessionTitle,
        projectId: null,
        projectName: "项目一",
        botId: null,
        botName: null,
        role: null,
        roleLabel: "",
        streamId: null,
        executorLabel: "",
        mountedFunctions: [],
        pendingCount: 0,
      },
    } as unknown as SidebarRailState;
  }

  it("viewingOther=true → 写明放入当前查看会话（标题）并切换主窗口；非查看其他会话保持原简短提示", async () => {
    const writer = vi.fn(async () => ({ ok: true as const, via: "host" as const, message: "已写入" }));
    setActiveHostDraftWriter(writer as unknown as HostDraftWriter);

    const first = render(
      <MaterialsPane store={{} as never} state={makeState("被查看的会话")} viewingOther />,
    );
    fireEvent.click(screen.getByRole("button", { name: "提示词" }));
    await waitFor(() => expect(writer).toHaveBeenCalledTimes(1));
    expect(writer.mock.calls[0]![0]).toBe("h1");
    expect(
      await screen.findByText("已将使用教程放入当前查看会话（被查看的会话）的输入框，并切换主窗口到该会话"),
    ).toBeTruthy();
    first.unmount();

    render(<MaterialsPane store={{} as never} state={makeState("当前会话")} />);
    fireEvent.click(screen.getByRole("button", { name: "提示词" }));
    expect(
      await screen.findByText(/已把使用教程追加到当前会话输入框，可继续补充要求后发送/),
    ).toBeTruthy();
  });
});

describe("YELLOW-B-09 窄容器下职能二级顶栏保持单行不折行", () => {
  it("≤480px 容器规则改为 flex-wrap:nowrap + overflow-x:auto（与记忆页单行策略一致）", () => {
    expect(galleryStyle).toContain(
      "@container n1b (max-width:480px){.crew-bar.sf-subnav-bar{flex-wrap:nowrap;overflow-x:auto;",
    );
    expect(galleryStyle).not.toContain(
      "@container n1b (max-width:480px){.crew-bar.sf-subnav-bar{flex-wrap:wrap",
    );
  });
});
