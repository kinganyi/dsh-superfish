// @vitest-environment jsdom
/**
 * FB-S1 回归（R-05 / R-06）：
 * - R-05：划选「转发文本」弹窗改由独立常驻 React root 承载；宿主划选浮层卸载（unmount）后弹窗仍保持打开，
 *   选文快照不丢失，点关闭按钮后才关闭。
 * - R-06：目标会话下拉（触发框 + 面板顶部自动聚焦搜索框 + 默认列出全部可选会话），过滤关闭/丢失/归档/空壳/
 *   无宿主标识/当前源会话，并按「项目会话」优先于「其他会话」分组；支持鼠标、键盘上下选择/Enter/Escape（只收下拉）。
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionForwardDialog } from "../src/client/forward/SessionForwardDialog.tsx";
import { SelectionForwardSlot } from "../src/client/native-slots/SelectionForwardSlot.tsx";
import {
  disposeSelectionForwardHost,
  ensureSelectionForwardHostMounted,
} from "../src/client/forward/ForwardDialogHost.tsx";
import { closeSelectionForward } from "../src/client/forward/selectionForwardBus.ts";
import { setActiveHostDraftWriter } from "../src/client/forward/hostDraftWriter.ts";
import { getForwardLiveHostSnapshot, setForwardHostSessionContext } from "../src/client/forward/hostSessionSnapshot.ts";
import {
  filterForwardSessionTargets,
  formatSessionMetaLabel,
  type ForwardLiveHostSnapshot,
  type RawForwardSessionRow,
} from "../src/client/forward/sessionForwardModel.ts";

const SELF_ID = "sess-self";

const MIXED_ROWS: readonly RawForwardSessionRow[] = [
  {
    sessionId: SELF_ID, sessionUid: "uid-self", host: "dsh", title: "当前源会话", botName: "自己",
    projectId: "proj-1", status: "active", lastSeenAt: "2026-12-28T11:00:00.000Z",
  },
  {
    sessionId: "sess-proj-active", sessionUid: "uid-pa", host: "dsh", title: "项目活跃会话", botName: "分镜伙伴",
    projectId: "proj-1", projectKey: "yanwen", status: "active", lastSeenAt: "2026-12-28T09:00:00.000Z",
  },
  {
    sessionId: "sess-proj-idle", sessionUid: "uid-pi", host: "dsh", title: "项目空闲会话", botName: "编剧伙伴",
    projectId: "proj-2", status: "idle", lastSeenAt: "2026-12-28T07:00:00.000Z",
  },
  {
    sessionId: "sess-other-active", sessionUid: "uid-oa", host: "dsh", title: "日常活跃会话", botName: "写作伙伴",
    projectId: null, status: "active", lastSeenAt: "2026-12-28T10:00:00.000Z",
  },
  {
    sessionId: "sess-other-untitled", sessionUid: "uid-ou", host: "dsh", title: "   ", botName: "无名伙伴",
    projectId: null, status: "idle", lastSeenAt: "2026-12-27T10:00:00.000Z",
  },
  { sessionId: "sess-closed", sessionUid: "uid-closed", host: "dsh", title: "已关闭会话", status: "closed", closedAt: "2026-12-28T09:30:00.000Z" },
  { sessionId: "sess-lost", sessionUid: "uid-lost", host: "dsh", title: "已丢失会话", status: "lost" },
  { sessionId: "sess-archived", sessionUid: "uid-arch", host: "dsh", title: "已归档会话", projectId: "proj-1", status: "active", hostArchived: true },
  { sessionId: "sess-blank", sessionUid: "uid-blank", host: "dsh", title: "空壳会话", status: "active", hostBlank: true },
  { sessionId: "", sessionUid: "uid-no-sid", host: "dsh", title: "无会话标识", status: "active" },
  { sessionId: "sess-no-uid", sessionUid: "   ", host: "dsh", title: "无 UID 会话", status: "active" },
];

const EXPECTED_IDS = ["sess-proj-active", "sess-proj-idle", "sess-other-active", "sess-other-untitled"];

function mockSessionsFetch(rows: readonly RawForwardSessionRow[] = MIXED_ROWS, okFlag = true) {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("/sessions")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: okFlag, data: okFlag ? rows : undefined, error: okFlag ? null : { code: "ERR" } }),
      };
    }
    return { ok: false, status: 404, json: async () => ({ ok: false }) };
  });
}

function currentItemIds(): string[] {
  return Array.from(document.querySelectorAll('[data-testid="session-forward-item"]')).map((n) => n.getAttribute("data-session-id") ?? "");
}

function currentGroupTitles(): string[] {
  return screen.queryAllByTestId("session-forward-group-title").map((n) => n.textContent ?? "");
}

afterEach(() => {
  cleanup();
  disposeSelectionForwardHost();
  closeSelectionForward();
  setActiveHostDraftWriter(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("R-05 划选转发弹窗与划选浮层生命周期解耦", () => {
  it("宿主划选浮层整树卸载后弹窗仍保持打开且保留选文快照，点关闭按钮后才关闭", async () => {
    vi.stubGlobal("fetch", mockSessionsFetch());
    const selected = "划选出来的这一段原文，必须在浮层卸载后仍然保留。";
    const clearSelection = vi.fn();
    const dismiss = vi.fn();
    const { unmount } = render(createElement(SelectionForwardSlot, {
      readText: () => selected,
      clearSelection,
      dismiss,
      sessionId: SELF_ID,
    }));

    // 生命周期归 registerNativeSlots 所有：仅渲染划选浮层不提前挂宿主，点击转发时才兜底 ensure。
    expect(document.querySelector("[data-sf-selection-forward-host]")).toBeNull();
    fireEvent.click(screen.getByTestId("selection-forward-slot-button"));

    expect(document.querySelectorAll("[data-sf-selection-forward-host]").length).toBe(1);
    await waitFor(() => expect(screen.getByTestId("session-forward-dialog")).toBeTruthy());
    await waitFor(() => expect(screen.getByTestId("session-forward-source-card").textContent).toContain(selected));
    await waitFor(() => expect(currentItemIds()).toEqual(EXPECTED_IDS));
    expect(dismiss).toHaveBeenCalledTimes(1);
    expect(clearSelection).toHaveBeenCalledTimes(1);

    // 宿主收起划选浮层：整个 SelectionForwardSlot 子树被卸载。
    unmount();
    await waitFor(() => expect(screen.queryByTestId("selection-forward-slot-button")).toBeNull());

    // 弹窗（独立 root）仍然打开可见，选文快照仍是原文。
    expect(document.querySelectorAll("[data-sf-selection-forward-host]").length).toBe(1);
    expect(screen.getByTestId("session-forward-dialog")).toBeTruthy();
    const card = screen.getByTestId("session-forward-source-card");
    expect(card.textContent).toContain(selected);
    expect(card.textContent).toContain(`共 ${selected.length} 字`);
    expect(currentItemIds()).toEqual(EXPECTED_IDS);

    // 关闭按钮正常工作。
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    await waitFor(() => expect(screen.queryByTestId("session-forward-dialog")).toBeNull());
    expect(document.querySelector("[data-sf-selection-forward-host]")).toBeTruthy();
  });

  it("常驻宿主 ensure 引用计数：重复调用只挂一个宿主，引用归零前不卸载，归零后可重新挂载", () => {
    const first = ensureSelectionForwardHostMounted();
    const second = ensureSelectionForwardHostMounted();
    expect(document.querySelectorAll("[data-sf-selection-forward-host]").length).toBe(1);
    first();
    first();
    // 仍有一个调用方持有宿主引用：dispose 不能卸载共享宿主（否则会连带关掉打开中的弹窗）。
    expect(document.querySelectorAll("[data-sf-selection-forward-host]").length).toBe(1);
    second();
    expect(document.querySelectorAll("[data-sf-selection-forward-host]").length).toBe(0);
    const third = ensureSelectionForwardHostMounted();
    expect(document.querySelectorAll("[data-sf-selection-forward-host]").length).toBe(1);
    third();
    expect(document.querySelectorAll("[data-sf-selection-forward-host]").length).toBe(0);
  });
});

describe("R-06 目标会话过滤、分组与下拉选择", () => {
  it("模型：剔除关闭/丢失/归档/空壳/缺 sessionId 或 sessionUid/当前源会话；项目会话优先，标题不裸晒 sessionId", () => {
    const result = filterForwardSessionTargets(MIXED_ROWS, { currentHostSessionId: SELF_ID });
    expect(result.items.map((item) => item.sessionId)).toEqual(EXPECTED_IDS);
    expect(result.totalMatched).toBe(4);
    expect(result.groups.map((g) => [g.key, g.label, g.items.map((item) => item.sessionId)])).toEqual([
      ["project", "项目会话", ["sess-proj-active", "sess-proj-idle"]],
      ["other", "其他会话", ["sess-other-active", "sess-other-untitled"]],
    ]);

    const untitled = result.items.find((item) => item.sessionId === "sess-other-untitled")!;
    expect(untitled.title).toBe("未命名会话 · 无名伙伴");
    expect(untitled.title).not.toContain("sess-other-untitled");
    expect(formatSessionMetaLabel(untitled)).toContain("无名伙伴");
    expect(formatSessionMetaLabel(untitled)).not.toContain("sess-other-untitled");

    expect(filterForwardSessionTargets(MIXED_ROWS, { currentHostSessionId: SELF_ID, query: "日常" }).items.map((item) => item.sessionId)).toEqual(["sess-other-active"]);
    expect(filterForwardSessionTargets(MIXED_ROWS, { currentHostSessionId: SELF_ID, query: "项目活跃" }).groups.map((g) => g.key)).toEqual(["project"]);
    expect(filterForwardSessionTargets(MIXED_ROWS, { currentHostSessionId: SELF_ID, query: "完全不存在" }).items).toEqual([]);
  });

  it("模型：宿主实时快照交叉核对（归档集合、空白/子代理行、宿主已不列出的会话）", () => {
    const rows: readonly RawForwardSessionRow[] = [
      { sessionId: "live-ok", sessionUid: "u1", host: "dsh", title: "宿主在列", status: "active", lastSeenAt: "2026-12-28T10:00:00.000Z" },
      { sessionId: "live-rewind", sessionUid: "u2", host: "dsh", title: "回退分支", status: "active", lastSeenAt: "2026-12-28T09:00:00.000Z" },
      { sessionId: "live-gone", sessionUid: "u3", host: "dsh", title: "宿主已不列", status: "active", lastSeenAt: "2026-12-28T08:00:00.000Z" },
      { sessionId: "live-arch", sessionUid: "u4", host: "dsh", title: "宿主归档", status: "active" },
      { sessionId: "live-blank", sessionUid: "u5", host: "dsh", title: "宿主空白", status: "active" },
      { sessionId: "live-sub", sessionUid: "u6", host: "dsh", title: "宿主子代理", status: "active" },
    ];
    const liveHost: ForwardLiveHostSnapshot = {
      archivedIds: ["live-arch"],
      listed: [
        { id: "live-ok", title: "宿主在列", blank: false },
        { id: "live-rewind", title: "回退分支", blank: false, origin: "rewind" },
        { id: "live-blank", title: "宿主空白", blank: true },
        { id: "live-sub", title: "宿主子代理", blank: false, origin: "subagent" },
      ],
    };
    expect(filterForwardSessionTargets(rows, { liveHost }).items.map((item) => item.sessionId)).toEqual(["live-ok", "live-rewind"]);
    // 列表尚未 ready（null）时只应用归档集合，不因空列表误杀全部会话。
    const notReadyIds = filterForwardSessionTargets(rows, { liveHost: { archivedIds: ["live-arch"], listed: null } })
      .items.map((item) => item.sessionId).sort();
    expect(notReadyIds).toEqual(["live-blank", "live-gone", "live-ok", "live-rewind", "live-sub"].sort());
    // ready 但为空：宿主已无任何可选会话。
    expect(filterForwardSessionTargets(rows, { liveHost: { archivedIds: [], listed: [] } }).items).toEqual([]);
  });

  it("宿主快照桥：从 ctx.get('sessions').list / ctx.get('workspaces').list 读取归档集合与在列会话", () => {
    const sessionsSnap = {
      phase: "ready",
      ids: ["live-ok", "live-blank", "live-sub"],
      byId: {
        "live-ok": { id: "live-ok", title: "宿主在列", blank: false },
        "live-blank": { id: "live-blank", title: "宿主空白", blank: true },
        "live-sub": { id: "live-sub", title: "宿主子代理", blank: false, origin: "subagent" },
      },
    };
    const workspacesSnap = { archivedSessionIds: ["live-arch"] };
    const ctx = {
      get(name: string) {
        if (name === "sessions") return { list: { getSnapshot: () => sessionsSnap } };
        if (name === "workspaces") return { list: { getSnapshot: () => workspacesSnap } };
        return undefined;
      },
    };
    const dispose = setForwardHostSessionContext(ctx);
    const snapshot = getForwardLiveHostSnapshot();
    expect(snapshot.archivedIds).toEqual(["live-arch"]);
    expect(snapshot.listed?.map((row) => row.id)).toEqual(["live-ok", "live-blank", "live-sub"]);
    expect(snapshot.listed?.find((row) => row.id === "live-blank")?.blank).toBe(true);

    const rows: readonly RawForwardSessionRow[] = [
      { sessionId: "live-ok", sessionUid: "u1", host: "dsh", title: "宿主在列", status: "active" },
      { sessionId: "live-arch", sessionUid: "u2", host: "dsh", title: "宿主归档", status: "active" },
      { sessionId: "live-blank", sessionUid: "u3", host: "dsh", title: "宿主空白", status: "active" },
      { sessionId: "live-sub", sessionUid: "u4", host: "dsh", title: "宿主子代理", status: "active" },
      { sessionId: "live-gone", sessionUid: "u5", host: "dsh", title: "宿主已不列", status: "active" },
    ];
    expect(filterForwardSessionTargets(rows, { liveHost: snapshot }).items.map((item) => item.sessionId)).toEqual(["live-ok"]);

    dispose();
    expect(getForwardLiveHostSnapshot()).toEqual({ archivedIds: [], listed: null });
    dispose();
  });

  it("UI：打开下拉即可直接看到分组列表（搜索框自动聚焦），搜索过滤、选项回填、清空重选与草稿写入", async () => {
    vi.stubGlobal("fetch", mockSessionsFetch());
    const writer = vi.fn(async (_id: string, _text: string) => ({ ok: true as const, via: "host" as const, message: "已放入目标输入框草稿" }));
    const onClose = vi.fn();
    render(createElement(SessionForwardDialog, {
      open: true,
      selectedText: "要转发的完整原文",
      sourceLabel: "当前会话选段",
      currentHostSessionId: SELF_ID,
      hostDraftWriter: writer,
      onClose,
    }));

    await waitFor(() => expect(currentItemIds()).toEqual(EXPECTED_IDS));
    for (const excluded of ["sess-self", "sess-closed", "sess-lost", "sess-archived", "sess-blank", "sess-no-uid"]) {
      expect(currentItemIds()).not.toContain(excluded);
    }

    const trigger = screen.getByTestId("session-forward-trigger") as HTMLButtonElement;
    const dropdown = screen.getByTestId("session-forward-dropdown");
    // 默认收起且不预选任何目标：触发框显示明确占位，两个发送按钮均禁用。
    expect(dropdown.hasAttribute("hidden")).toBe(true);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(trigger.textContent).toContain("请选择目标会话");
    expect(trigger.getAttribute("data-session-uid")).toBeNull();
    expect((screen.getByTestId("session-forward-draft") as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId("session-forward-send") as HTMLButtonElement).disabled).toBe(true);

    // 点开下拉：搜索框出现并自动聚焦，未输入时即直接展示全部可选会话。
    fireEvent.click(trigger);
    expect(dropdown.hasAttribute("hidden")).toBe(false);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    const search = screen.getByTestId("session-forward-search") as HTMLInputElement;
    await waitFor(() => expect(document.activeElement).toBe(search));
    expect(currentItemIds()).toEqual(EXPECTED_IDS);
    expect(currentGroupTitles()).toEqual(["项目会话", "其他会话"]);

    // 组内条目严格分组：项目会话在前、其他会话在后；无标题会话有友好兜底名且不泄露 sessionId。
    const itemGroups = Array.from(document.querySelectorAll('[data-testid="session-forward-item"]')).map((n) => n.getAttribute("data-group"));
    expect(itemGroups).toEqual(["project", "project", "other", "other"]);
    const untitledBtn = document.querySelector('[data-testid="session-forward-item"][data-session-id="sess-other-untitled"]') as HTMLElement;
    expect(untitledBtn.textContent).toContain("未命名会话 · 无名伙伴");
    expect(untitledBtn.textContent).not.toContain("sess-other-untitled");

    // 搜索过滤：只剩「其他会话」时不渲染空的「项目会话」组标题。
    fireEvent.change(search, { target: { value: "日常" } });
    await waitFor(() => expect(currentItemIds()).toEqual(["sess-other-active"]));
    expect(currentGroupTitles()).toEqual(["其他会话"]);

    fireEvent.change(search, { target: { value: "项目" } });
    await waitFor(() => expect(currentItemIds()).toEqual(["sess-proj-active", "sess-proj-idle"]));
    expect(currentGroupTitles()).toEqual(["项目会话"]);

    fireEvent.change(search, { target: { value: "不存在的关键词" } });
    await waitFor(() => expect(screen.getByTestId("session-forward-empty")).toBeTruthy());
    expect(currentGroupTitles()).toEqual([]);

    // 清空搜索后点击选项：收起下拉并把所选会话回填到触发框。
    fireEvent.change(search, { target: { value: "" } });
    await waitFor(() => expect(currentItemIds()).toEqual(EXPECTED_IDS));
    const otherBtn = document.querySelector('[data-testid="session-forward-item"][data-session-id="sess-other-active"]') as HTMLButtonElement;
    fireEvent.click(otherBtn);
    expect(dropdown.hasAttribute("hidden")).toBe(true);
    expect(trigger.textContent).toContain("日常活跃会话");

    // 一键清空重选：回到 placeholder，主按钮禁用；再点开改选项目会话。
    fireEvent.click(screen.getByTestId("session-forward-clear"));
    expect(trigger.textContent).toContain("请选择目标会话");
    expect((screen.getByTestId("session-forward-draft") as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId("session-forward-send") as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(trigger);
    const projBtn = document.querySelector('[data-testid="session-forward-item"][data-session-id="sess-proj-active"]') as HTMLButtonElement;
    fireEvent.click(projBtn);
    expect(trigger.textContent).toContain("项目活跃会话");

    // R-29 底部按钮规范：只有「直接发送」（次级 sf-btn）与「发送到对话框」（唯一实心主按钮），不再有复制文本。
    const sendBtn = screen.getByTestId("session-forward-send") as HTMLButtonElement;
    const draftBtn = screen.getByTestId("session-forward-draft") as HTMLButtonElement;
    expect(screen.queryByTestId("session-forward-copy")).toBeNull();
    expect(sendBtn.textContent).toBe("直接发送");
    expect(draftBtn.textContent).toBe("发送到对话框");
    expect(sendBtn.className).toContain("sf-btn");
    expect(sendBtn.className).not.toContain("sf-btn-primary");
    expect(draftBtn.className).toContain("sf-btn");
    expect(draftBtn.className).toContain("sf-btn-primary");
    expect(document.querySelectorAll('[data-testid="session-forward-dialog"] .sf-btn-primary').length).toBe(1);
    expect(draftBtn.disabled).toBe(false);
    expect(sendBtn.disabled).toBe(false);

    fireEvent.click(draftBtn);
    await waitFor(() => expect(writer).toHaveBeenCalledTimes(1));
    expect(writer.mock.calls[0]![0]).toBe("sess-proj-active");
    expect(String(writer.mock.calls[0]![1])).toContain("要转发的完整原文");
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it("UI：键盘 ArrowDown/ArrowUp 切换高亮、Enter 选中；Escape 只收下拉且不误关整个弹窗", async () => {
    vi.stubGlobal("fetch", mockSessionsFetch());
    const onClose = vi.fn();
    render(createElement(SessionForwardDialog, {
      open: true,
      selectedText: "键盘测试文本",
      sourceLabel: "当前会话选段",
      currentHostSessionId: SELF_ID,
      onClose,
    }));
    await waitFor(() => expect(currentItemIds()).toEqual(EXPECTED_IDS));

    const trigger = screen.getByTestId("session-forward-trigger") as HTMLButtonElement;
    fireEvent.click(trigger);
    const search = screen.getByTestId("session-forward-search") as HTMLInputElement;
    await waitFor(() => expect(document.activeElement).toBe(search));
    const itemEls = (): HTMLElement[] => Array.from(document.querySelectorAll('[data-testid="session-forward-item"]'));

    // 初始高亮默认选中的第 0 项；ArrowDown -> 第 1 项；ArrowUp 回到第 0 项；再 ArrowDown -> 第 1 项。
    await waitFor(() => expect(itemEls()[0]!.getAttribute("data-active")).toBe("true"));
    fireEvent.keyDown(search, { key: "ArrowDown" });
    await waitFor(() => expect(itemEls()[1]!.getAttribute("data-active")).toBe("true"));
    fireEvent.keyDown(search, { key: "ArrowUp" });
    await waitFor(() => expect(itemEls()[0]!.getAttribute("data-active")).toBe("true"));
    fireEvent.keyDown(search, { key: "ArrowDown" });
    await waitFor(() => expect(itemEls()[1]!.getAttribute("data-active")).toBe("true"));

    fireEvent.keyDown(search, { key: "Enter" });
    expect(trigger.textContent).toContain("项目空闲会话");
    expect(screen.getByTestId("session-forward-dropdown").hasAttribute("hidden")).toBe(true);

    // 再次打开后按 Escape：只收起下拉，弹窗仍在且 onClose 未被调用。
    fireEvent.click(trigger);
    await waitFor(() => expect(screen.getByTestId("session-forward-dropdown").hasAttribute("hidden")).toBe(false));
    const reopenedSearch = screen.getByTestId("session-forward-search") as HTMLInputElement;
    await waitFor(() => expect(document.activeElement).toBe(reopenedSearch));
    fireEvent.keyDown(reopenedSearch, { key: "Escape" });
    await waitFor(() => expect(screen.getByTestId("session-forward-dropdown").hasAttribute("hidden")).toBe(true));
    expect(screen.getByTestId("session-forward-dialog")).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();

    // 收起状态下再按 Escape（OverlayManager 关弹窗）才会触发 onClose。
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });
});
