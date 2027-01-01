// @vitest-environment jsdom
/**
 * 右栏 365px 交互简化（PD 包）：
 * - S06：权限开关大白话文案；无未保存正文草稿时一次点击即存；有未保存草稿时只改本地并提示点「保存」
 * - S11：便签筛选收进带激活计数的「筛选」面板，保留「已删除」label/筛选标签/按标签分组/清除筛选
 * - S11/S03/S16：资料工作台筛选摘要带激活计数、空态给就地动作、会话便签摘要取内容而非 UUID
 * - S03：成果空态区分筛选并给「查看在做 / 查看已定稿 / 查看待你看」就地切换
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SidebarRailView } from "../src/client/sidebar-rail/index.tsx";
import { createSidebarRailStore } from "../src/client/sidebar-rail/store.ts";
import { clearRememberedViewTabs } from "../src/client/sidebar-rail/state.ts";
import { getLibraryStore, resetLibraryStores } from "../src/client/library-core/store.ts";
import type { RailClient } from "../src/client/sidebar-rail/client.ts";
import type { RailContextDto, RailNoteDto } from "../src/shared/sidebar-rail-contract.ts";

afterEach(() => { vi.useRealTimers(); cleanup(); clearRememberedViewTabs(); resetLibraryStores(); });
const TS = "2026-12-26T10:00:00.000Z";
const context: RailContextDto = {
  sessionUid: "s1", hostSessionId: "h1", sessionTitle: "会话一", projectId: "p1", projectName: "项目一",
  botId: "b1", botName: "小鲸", role: "worker", roleLabel: "执行", streamId: "st1", executorLabel: "本机",
  mountedFunctions: [], pendingCount: 0,
};
function note(patch: Partial<RailNoteDto> = {}): RailNoteDto {
  return {
    noteId: "n1", sessionUid: "s1", projectId: "p1", title: "标题", body: "原文", color: "yellow", pinned: false,
    done: false, shareWithBot: false, libraryItemId: null, librarySync: null, baseRevision: 1, deletedAt: null,
    lastSentAt: null, lastSentStatus: null, createdAt: TS, updatedAt: TS, sourceSessionTitle: null, ...patch,
  };
}
function mocks(over: Record<string, unknown> = {}) {
  return {
    getContext: vi.fn(async () => context), getContextReceipt: vi.fn(), listFunctions: vi.fn(async () => ({ items: [] })),
    mountFunction: vi.fn(), unmountFunction: vi.fn(),
    listOutcomes: vi.fn(async () => ({ items: [], total: 0, filter: "review" as const })),
    listNotes: vi.fn(async () => ({ items: [note()], total: 1 })), createNote: vi.fn(async () => note({ noteId: "n2" })),
    updateNote: vi.fn(async (noteId: string, input: { baseRevision: number; patch: Partial<RailNoteDto> }) => {
      const updated: RailNoteDto = { ...note({ noteId }), ...(input.patch as RailNoteDto), noteId, baseRevision: input.baseRevision + 1 };
      return updated;
    }), deleteNote: vi.fn(), restoreNote: vi.fn(async () => note()),
    sendNote: vi.fn(), syncNotes: vi.fn(), searchMaterials: vi.fn(), getMaterialDetail: vi.fn(), authorizeMaterial: vi.fn(),
    deliverBasket: vi.fn(), listInbox: vi.fn(async () => ({ items: [], pendingCount: 0, notes: [] })), answerQuestion: vi.fn(), decideApproval: vi.fn(),
    getArtifactSnapshot: vi.fn(), captureArtifactSnapshot: vi.fn(), reviewAnnotation: vi.fn(), listProjectSessions: vi.fn(async () => []),
    ...over,
  };
}
const tab = (name: string) => screen.getByRole("button", { name: new RegExp(`^${name}`) });

describe("S06 便签权限：简洁标签 + 工具提示说明 + 开关一次点击即存", () => {
  it("无未保存正文草稿时，勾选「允许伙伴参考」立即保存（不用再点保存按钮），旧长文案不再出现", async () => {
    const m = mocks();
    m.updateNote.mockResolvedValueOnce(note({ shareWithBot: true, baseRevision: 2 }));
    const store = createSidebarRailStore(m as unknown as RailClient, { uuid: () => "r" });
    await store.setSessionUid("s1");
    render(<SidebarRailView store={store} />);
    fireEvent.click(tab("提示词便签"));
    const card = screen.getByLabelText("便签-n1");
    fireEvent.click(card.querySelector(".sfr-note-summary")!);
    expect(card.textContent).not.toContain("跨项目管你在哪看到它");
    expect(card.textContent).not.toContain("自动带入本会话伙伴的上下文；便签标记完成后不再带入。");
    const share = within(card).getByRole("checkbox", { name: "允许伙伴参考" });
    expect(share.closest("label")?.getAttribute("title")).toBe("允许本会话伙伴参考：自动带入本会话伙伴的上下文，标记完成后不再带入。");
    fireEvent.click(share);
    await waitFor(() => expect(m.updateNote).toHaveBeenCalledWith("n1", { baseRevision: 1, patch: { shareWithBot: true } }));
  });

  it("O2：同项目但 sessionUid 不同的便签，简洁标签与工具提示仍如实指向来源会话而不是当前查看会话", async () => {
    const m = mocks({ listNotes: vi.fn(async () => ({ items: [
      note({ noteId: "n-other", sessionUid: "s2", sourceSessionTitle: "会话二", title: "别处便签", body: "来源会话的便签" }),
    ], total: 1 })) });
    const store = createSidebarRailStore(m as unknown as RailClient, { uuid: () => "r" });
    await store.setSessionUid("s1");
    render(<SidebarRailView store={store} />);
    fireEvent.click(tab("提示词便签"));
    const card = screen.getByLabelText("便签-n-other");
    fireEvent.click(card.querySelector(".sfr-note-summary")!);
    expect(card.textContent).not.toContain("跨项目管你在哪看到它");
    expect(card.textContent).not.toContain("自动带入本会话伙伴的上下文；便签标记完成后不再带入。");
    const share = within(card).getByRole("checkbox", { name: "允许来源会话伙伴参考" });
    expect(within(card).queryByRole("checkbox", { name: "允许伙伴参考" })).toBeNull();
    const shareTitle = share.closest("label")?.getAttribute("title");
    expect(shareTitle).toBe("允许来源会话伙伴参考：只带入该便签来源会话伙伴的上下文，不带入当前查看会话；标记完成后不再带入。");
    // 勾选仍只发送既定权限字段 shareWithBot，不改后端契约字段名。
    fireEvent.click(share);
    await waitFor(() => expect(m.updateNote).toHaveBeenCalledWith("n-other", { baseRevision: 1, patch: { shareWithBot: true } }));
  });

  it("还有未保存正文草稿时，输入法组合未上屏期间权限开关绝不偷存正文，上屏后按自动保存合并落库且绝不发送", async () => {
    const m = mocks();
    const store = createSidebarRailStore(m as unknown as RailClient, { uuid: () => "r" });
    await store.setSessionUid("s1");
    render(<SidebarRailView store={store} />);
    fireEvent.click(tab("提示词便签"));
    const card = screen.getByLabelText("便签-n1");
    fireEvent.click(card.querySelector(".sfr-note-summary")!);
    const textarea = within(card).getByLabelText("便签正文-n1") as HTMLTextAreaElement;
    const cross = within(card).getByRole("checkbox", { name: "其他项目也可见" }) as HTMLInputElement;
    const advance = async (ms: number): Promise<void> => {
      await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    };
    try {
      vi.useFakeTimers();
      // 输入法组合未上屏：权限开关只改本地草稿，不偷存正文/权限，也不触发会话发送。
      fireEvent.compositionStart(textarea);
      fireEvent.change(textarea, { target: { value: "我还没写完的半截草稿" } });
      fireEvent.click(cross);
      expect(cross.checked).toBe(true);
      expect(store.getState().notes.drafts.n1?.body).toBe("我还没写完的半截草稿");
      expect(store.getState().notes.drafts.n1?.crossProject).toBe(true);
      expect(store.getState().notes.dirtyIds).toContain("n1");
      expect(within(card).getByText("未保存")).toBeTruthy();
      expect(card.textContent).not.toContain("有未保存修改，点下方「保存」一起生效。");
      await advance(2000);
      expect(m.updateNote).not.toHaveBeenCalled();
      expect(m.sendNote).not.toHaveBeenCalled();

      // 上屏后按 IN-022 自动保存：700ms 停输合并提交（正文 + 权限），无手动「保存」按钮，不丢草稿。
      fireEvent.compositionEnd(textarea);
      await advance(699);
      expect(m.updateNote).not.toHaveBeenCalled();
      await advance(1);
      expect(m.updateNote).toHaveBeenCalledTimes(1);
      expect(m.updateNote).toHaveBeenLastCalledWith("n1", {
        baseRevision: 1,
        patch: { body: "我还没写完的半截草稿", crossProject: true },
      });
      await advance(0);
      expect(store.getState().notes.dirtyIds).toEqual([]);
      expect((within(card).getByLabelText("便签正文-n1") as HTMLTextAreaElement).value).toBe("我还没写完的半截草稿");
      expect((within(card).getByRole("checkbox", { name: "其他项目也可见" }) as HTMLInputElement).checked).toBe(true);
      expect(within(card).queryByRole("button", { name: "保存" })).toBeNull();
      expect(m.sendNote).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("权限开关保护：版本冲突期间开关禁用且不写服务端、不触发发送", async () => {
    const m = mocks();
    const store = createSidebarRailStore(m as unknown as RailClient, { uuid: () => "r" });
    await store.setSessionUid("s1");
    render(<SidebarRailView store={store} />);
    fireEvent.click(tab("提示词便签"));
    const card = screen.getByLabelText("便签-n1");
    fireEvent.click(card.querySelector(".sfr-note-summary")!);
    const textarea = within(card).getByLabelText("便签正文-n1") as HTMLTextAreaElement;
    const advance = async (ms: number): Promise<void> => {
      await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    };
    try {
      vi.useFakeTimers();
      m.updateNote.mockRejectedValueOnce(Object.assign(new Error("便签已被其他窗口修改"), { status: 409, code: "RAIL_NOTE_CONFLICT" }));
      fireEvent.change(textarea, { target: { value: "冲突前的本地草稿" } });
      await advance(700);
      expect(m.updateNote).toHaveBeenCalledTimes(1);
      expect(store.getState().notes.conflictIds).toContain("n1");
      expect(screen.getByText("这张便签已在别处修改，点击加载最新版本后再改")).toBeTruthy();
      m.updateNote.mockClear();

      const cross = within(card).getByRole("checkbox", { name: "其他项目也可见" }) as HTMLInputElement;
      const share = within(card).getByRole("checkbox", { name: "允许伙伴参考" }) as HTMLInputElement;
      expect(cross.disabled).toBe(true);
      expect(share.disabled).toBe(true);
      fireEvent.click(cross);
      fireEvent.click(share);
      await advance(2000);
      expect(m.updateNote).not.toHaveBeenCalled();
      expect(store.getState().notes.conflictIds).toContain("n1");
      expect(store.getState().notes.drafts.n1?.body).toBe("冲突前的本地草稿");
      expect(m.sendNote).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("权限开关触发保存失败时保留权限草稿并如实提示、不自动重试，手动重试后落库且不发送", async () => {
    const m = mocks();
    const store = createSidebarRailStore(m as unknown as RailClient, { uuid: () => "r" });
    await store.setSessionUid("s1");
    render(<SidebarRailView store={store} />);
    fireEvent.click(tab("提示词便签"));
    const card = screen.getByLabelText("便签-n1");
    fireEvent.click(card.querySelector(".sfr-note-summary")!);
    const cross = within(card).getByRole("checkbox", { name: "其他项目也可见" }) as HTMLInputElement;
    const advance = async (ms: number): Promise<void> => {
      await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    };
    try {
      vi.useFakeTimers();
      m.updateNote.mockRejectedValueOnce(new Error("权限写库失败"));
      fireEvent.click(cross);
      expect(m.updateNote).toHaveBeenCalledTimes(1);
      expect(m.updateNote).toHaveBeenLastCalledWith("n1", { baseRevision: 1, patch: { crossProject: true } });
      await advance(0);
      expect(within(card).getByText("保存失败，草稿已保留。")).toBeTruthy();
      expect(screen.getByText("权限写库失败")).toBeTruthy();
      expect(store.getState().notes.dirtyIds).toContain("n1");
      expect(store.getState().notes.drafts.n1?.crossProject).toBe(true);
      expect((within(card).getByRole("checkbox", { name: "其他项目也可见" }) as HTMLInputElement).checked).toBe(true);
      await advance(5000);
      expect(m.updateNote).toHaveBeenCalledTimes(1);

      fireEvent.click(within(card).getByRole("button", { name: "重试保存" }));
      expect(m.updateNote).toHaveBeenCalledTimes(2);
      expect(m.updateNote).toHaveBeenLastCalledWith("n1", { baseRevision: 1, patch: { crossProject: true } });
      await advance(0);
      expect(store.getState().notes.dirtyIds).toEqual([]);
      expect(within(card).queryByText("保存失败，草稿已保留。")).toBeNull();
      expect((within(card).getByRole("checkbox", { name: "其他项目也可见" }) as HTMLInputElement).checked).toBe(true);
      expect(m.sendNote).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("同步到项目资料的归档语义保留在工具提示；新建便签的跨项目选项仍是同一句大白话", async () => {
    const m = mocks();
    const store = createSidebarRailStore(m as unknown as RailClient, { uuid: () => "r" });
    await store.setSessionUid("s1");
    render(<SidebarRailView store={store} />);
    fireEvent.click(tab("提示词便签"));
    // R-45：速记输入区默认折叠，新建便签的标签/跨项目选项在展开后仍保留原有语义。
    fireEvent.click(screen.getByTestId("notes-composer-toggle"));
    expect(screen.getByLabelText("新便签标签")).toBeTruthy();
    expect(screen.getByText(/只影响你自己看到的列表，不授权其他项目的伙伴。/)).toBeTruthy();
    const card = screen.getByLabelText("便签-n1");
    fireEvent.click(card.querySelector(".sfr-note-summary")!);
    const sync = within(card).getByRole("checkbox", { name: "同步到项目资料库" });
    expect(sync.closest("label")?.getAttribute("title")).toBe("关闭后原项目资料中的同步副本会归档，便签本身保留");
    expect(card.textContent).not.toContain("关闭后原项目资料中的同步副本会归档，便签本身保留。");
    expect(within(card).getByText("关闭「允许伙伴参考」后，伙伴不会自动读到这条便签。")).toBeTruthy();
  });
});

describe("S11 便签 365px 筛选面板：全部维度保留 + 激活计数徽标", () => {
  it("筛选收进一个带计数的面板：仅过滤条件计数，清除筛选不误清搜索框，完成可用", async () => {
    const m = mocks({ listNotes: vi.fn(async () => ({ items: [note({ tags: ["甲"] })], total: 1 })) });
    const store = createSidebarRailStore(m as unknown as RailClient, { uuid: () => "r" });
    await store.setSessionUid("s1");
    render(<SidebarRailView store={store} />);
    fireEvent.click(tab("提示词便签"));
    const summary = screen.getByLabelText("筛选便签");
    expect(summary.textContent).toBe("筛选");
    const details = summary.closest("details") as HTMLDetailsElement;
    details.open = true;
    // 已删除 label 文本精确保留
    fireEvent.click(screen.getByLabelText("已删除"));
    await waitFor(() => expect(summary.textContent).toBe("筛选 · 1"));
    // 筛选标签 select 仍在面板内
    fireEvent.change(screen.getByLabelText("筛选标签"), { target: { value: "甲" } });
    await waitFor(() => expect(summary.textContent).toBe("筛选 · 2"));
    const searchBox = screen.getByLabelText("搜索提示词") as HTMLInputElement;
    fireEvent.change(searchBox, { target: { value: "原文" } });
    fireEvent.click(screen.getByRole("button", { name: "按标签分组" }));
    // 分组是视图排列方式，不是过滤条件：计数不增加。
    await waitFor(() => expect(summary.textContent).toBe("筛选 · 2"));
    // 完成 收起面板
    fireEvent.click(screen.getByRole("button", { name: "完成" }));
    expect(details.open).toBe(false);
    // 再打开点清除筛选：恢复默认（已删除关闭、标签清空、分组关闭）
    details.open = true;
    fireEvent.click(screen.getByRole("button", { name: "清除筛选" }));
    await waitFor(() => expect(summary.textContent).toBe("筛选"));
    expect((screen.getByLabelText("筛选标签") as HTMLSelectElement).value).toBe("");
    expect(screen.getByRole("button", { name: "按标签分组" }).getAttribute("aria-pressed")).toBe("false");
    // Y1：清除筛选只清筛选条件，保留搜索框里用户输入的搜索词。
    expect(searchBox.value).toBe("原文");
  });

  it("365px 样式表：速记输入框不再 nowrap 挤压（.sfr-note-quick 允许换行），字号仍全部 ≥15px", () => {
    // 静态断言关键 CSS 规则（避免仅凭截图/口头）
    const css = readFileSync(join(process.cwd(), "src/client/sidebar-rail/styles.ts"), "utf8");
    expect(css).toMatch(/\.sfr-note-quick\s*\{[^}]*flex-wrap:\s*wrap/);
    expect(css).not.toMatch(/\.sfr-note-quick\s*\{[^}]*flex-wrap:\s*nowrap/);
    const rail = readFileSync(join(process.cwd(), "src/client/sidebar-rail/railPrint.ts"), "utf8");
    expect(rail).toMatch(/\.sfr-note-quick\s*\{[^}]*flex-wrap:\s*wrap/);
    expect(rail).toMatch(/\.sfr-note-quick\s+textarea\s*\{[^}]*flex:\s*1\s+1\s+100%/);
  });
});

describe("S03 / S11 / S16 资料工作台：筛选计数、空态动作与会话便签摘要", () => {
  const uuid = "9a927b63-8f37-4bd7-b486-000000000001";
  const base = { version: 1, account: "", note: "", links: [], source: "owner", sessionId: null, botId: null, updatedAt: TS };
  function mountWith(snapshot: unknown) {
    const lib = {
      snapshot: vi.fn(async () => snapshot), mutate: vi.fn(async () => ({ saved: true as const, id: "x" })),
      source: vi.fn(async () => ({ title: "", text: "", truncated: false })), authorizeForSession: vi.fn(),
    };
    resetLibraryStores(); getLibraryStore("p1", { client: lib as never });
    const m = mocks();
    const store = createSidebarRailStore(m as unknown as RailClient, { uuid: () => "r" });
    return { store, lib };
  }

  it("会话便签卡片摘要显示内容而非 UUID", async () => {
    const snapshot = { projects: [], members: [], supported: true, sources: [], items: [
      { ...base, id: "n1", kind: "note", title: "发布检查", location: `会话便签/${uuid}`, note: "发布后记得检查链接", environment: "会话便签", state: "active" },
    ] };
    const { store } = mountWith(snapshot);
    await store.setSessionUid("s1");
    render(<SidebarRailView store={store} />);
    const card = await screen.findByLabelText("资料-n1");
    expect(within(card).getByText("发布后记得检查链接")).toBeTruthy();
    expect(card.textContent).not.toContain(uuid);
  });

  it("Y4：会话便签摘要做空白归一与 80 字截断，超长全文不进入收起态 DOM", async () => {
    const raw = `发布检查\n\n记得核对 ${"长".repeat(120)}`;
    const expected = raw.replace(/\s+/g, " ").trim().slice(0, 80);
    expect(expected.length).toBe(80);
    const snapshot = { projects: [], members: [], supported: true, sources: [], items: [
      { ...base, id: "n1", kind: "note", title: "发布检查", location: `会话便签/${uuid}`, note: raw, environment: "会话便签", state: "active" },
    ] };
    const { store } = mountWith(snapshot);
    await store.setSessionUid("s1");
    render(<SidebarRailView store={store} />);
    const card = await screen.findByLabelText("资料-n1");
    expect(within(card).getByText(expected)).toBeTruthy();
    expect(card.textContent).not.toContain("长".repeat(71));
    expect(card.textContent).not.toContain("发布检查\n");
  });

  it("没有任何资料时给就地「新建资料」按钮；筛选无匹配时给就地「清除筛选」按钮", async () => {
    const empty = { projects: [], members: [], supported: true, sources: [], items: [] };
    const first = mountWith(empty);
    await first.store.setSessionUid("s1");
    render(<SidebarRailView store={first.store} />);
    await screen.findByText("这个项目还没有资料。");
    expect(screen.getByRole("button", { name: "新建资料" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "清除筛选" })).toBeNull();
    cleanup();

    // 有资料但筛选无匹配
    const snapshot = { projects: [], members: [], supported: true, sources: [], items: [
      { ...base, id: "m1", kind: "document", title: "项目规范", location: "资料库", note: "规范预览", environment: "", state: "active" },
    ] };
    const second = mountWith(snapshot);
    await second.store.setSessionUid("s1");
    render(<SidebarRailView store={second.store} />);
    await screen.findByText("项目规范");
    fireEvent.change(screen.getByLabelText("搜索资料"), { target: { value: "不存在的关键词" } });
    const emptyBox = document.querySelector('[data-empty="filtered"]') as HTMLElement;
    expect(emptyBox).toBeTruthy();
    expect(within(emptyBox).getByText("没有符合当前筛选的资料，试试清除筛选。")).toBeTruthy();
    expect(screen.queryByText("这个项目还没有资料。")).toBeNull();
    fireEvent.click(within(emptyBox).getByRole("button", { name: "清除筛选" }));
    await waitFor(() => expect(screen.getByText("项目规范")).toBeTruthy());
    expect((screen.getByLabelText("搜索资料") as HTMLInputElement).value).toBe("");
    expect(screen.getByLabelText("筛选项目资料").textContent).toBe("筛选 · 1 条");
  });

  it("资料工作台筛选摘要显示激活条件计数徽标（筛选 · N · M 条）", async () => {
    const snapshot = { projects: [], members: [], supported: true, sources: [], items: [
      { ...base, id: "p1", kind: "document", title: "待确认文档", location: "", note: "", environment: "", state: "pending" },
      { ...base, id: "a1", kind: "document", title: "在用文件", location: "", note: "", environment: "", state: "active" },
    ] };
    const { store } = mountWith(snapshot);
    await store.setSessionUid("s1");
    render(<SidebarRailView store={store} />);
    // IN-020：默认状态筛选「在用」、类别「全部」；默认非 all 状态计 1 个生效筛选，待确认不混入列表。
    await screen.findByText("在用文件", { selector: "strong" });
    expect(screen.queryByText("待确认文档", { selector: "strong" })).toBeNull();
    expect(screen.getByText("有 1 条待确认资料，请先收录或忽略")).toBeTruthy();
    const summary = screen.getByLabelText("筛选项目资料");
    expect(summary.textContent).toBe("筛选 · 1 · 1 条");

    fireEvent.click(summary);
    // 手选「全部」：无生效筛选前缀，两条资料都可见。
    fireEvent.click(screen.getByRole("button", { name: /全部 2/ }));
    await waitFor(() => expect(summary.textContent).toBe("筛选 · 2 条"));
    expect(screen.getByText("待确认文档", { selector: "strong" })).toBeTruthy();
    expect(screen.getByText("在用文件", { selector: "strong" })).toBeTruthy();

    // 切到「待确认」：1 个状态筛选条件、1 条匹配。
    fireEvent.click(screen.getByRole("button", { name: /待确认 1/ }));
    await waitFor(() => expect(screen.getByText("待确认文档", { selector: "strong" })).toBeTruthy());
    expect(summary.textContent).toBe("筛选 · 1 · 1 条");
    expect(screen.getByRole("button", { name: /待确认 1/ }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.queryByText("在用文件", { selector: "strong" })).toBeNull();

    // 叠加类别「文档与记忆」：2 个生效筛选、1 条匹配；再切到无匹配的「设备与连接」类别给出 2 个条件 0 条与就地清除。
    fireEvent.click(screen.getByRole("button", { name: "文档与记忆" }));
    await waitFor(() => expect(summary.textContent).toBe("筛选 · 2 · 1 条"));
    fireEvent.click(screen.getByRole("button", { name: "设备与连接" }));
    await waitFor(() => expect(summary.textContent).toBe("筛选 · 2 · 0 条"));
    const filteredEmpty = document.querySelector('[data-empty="filtered"]') as HTMLElement;
    expect(within(filteredEmpty).getByText("没有符合当前筛选的资料，试试清除筛选。")).toBeTruthy();
    fireEvent.click(within(filteredEmpty).getByRole("button", { name: "清除筛选" }));
    await waitFor(() => expect(summary.textContent).toBe("筛选 · 2 条"));

    // 重置复原默认「在用 + 类别全部」，不是 all。
    const details = summary.closest("details") as HTMLDetailsElement;
    if (!details.open) fireEvent.click(summary);
    fireEvent.click(screen.getByRole("button", { name: "重置" }));
    await waitFor(() => expect(summary.textContent).toBe("筛选 · 1 · 1 条"));
    expect(screen.getByRole("button", { name: /在用 1/ }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: "全部" }).getAttribute("aria-pressed")).toBe("true");
  });
});

describe("S03 成果空态：区分状态筛选并给就地切换（不再纯文字死胡同）", () => {
  it("待你看为空 → 查看在做；在做为空 → 查看已定稿；已定稿为空 → 查看待你看", async () => {
    const m = mocks();
    m.listOutcomes.mockImplementation(async (_uid: string, filter: string) => ({ items: [], total: 0, filter }));
    const store = createSidebarRailStore(m as unknown as RailClient, { uuid: () => "r" });
    await store.setSessionUid("s1");
    render(<SidebarRailView store={store} />);
    fireEvent.click(tab("项目成果"));
    expect(await screen.findByText("当前「待你看」筛选下暂无成果。")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "查看在做" }));
    expect(await screen.findByText("当前「在做」筛选下暂无成果。")).toBeTruthy();
    await waitFor(() => expect(m.listOutcomes).toHaveBeenLastCalledWith("s1", "active"));
    fireEvent.click(screen.getByRole("button", { name: "查看已定稿" }));
    expect(await screen.findByText("这里还没有成果。")).toBeTruthy();
    await waitFor(() => expect(m.listOutcomes).toHaveBeenLastCalledWith("s1", "done"));
    fireEvent.click(screen.getByRole("button", { name: "查看待你看" }));
    await waitFor(() => expect(m.listOutcomes).toHaveBeenLastCalledWith("s1", "review"));
  });
});
