// @vitest-environment jsdom
/** Sidebar rail R2 UI: applySidebarRail slots, SidebarRailView tabs and pane interactions. */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applySidebarRail, SidebarRailView } from "../src/client/sidebar-rail/index.tsx";
import { createSidebarRailStore } from "../src/client/sidebar-rail/store.ts";
import { sidebarRailCss } from "../src/client/sidebar-rail/styles.ts";
import { clearRememberedViewTabs } from "../src/client/sidebar-rail/state.ts";
import { getLibraryStore, resetLibraryStores } from "../src/client/library-core/store.ts";
import type { RailClient } from "../src/client/sidebar-rail/client.ts";
import type { RailContextDto, RailNoteDto } from "../src/shared/sidebar-rail-contract.ts";

afterEach(() => { cleanup(); clearRememberedViewTabs(); resetLibraryStores(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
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
function mocks() {
  return {
    getContext: vi.fn(async () => context), getContextReceipt: vi.fn(), listFunctions: vi.fn(async () => ({ items: [] })),
    mountFunction: vi.fn(), unmountFunction: vi.fn(), listOutcomes: vi.fn(async () => ({ items: [], total: 0, filter: "review" as const })),
    listNotes: vi.fn(async () => ({ items: [note()], total: 1 })), createNote: vi.fn(async () => note({ noteId: "n2" })),
    updateNote: vi.fn(async () => note({ baseRevision: 2 })), deleteNote: vi.fn(), restoreNote: vi.fn(async () => note()),
    sendNote: vi.fn(async () => ({ note: note({ lastSentAt: TS, lastSentStatus: "queued" as const }), receipt: { state: "queued" as const, message: "已投递到会话队列", targetSessionUid: "s1" } })),
    syncNotes: vi.fn(), searchMaterials: vi.fn(async () => ({ items: [], total: 0, limit: 30, query: null, kind: "all" as const })),
    getMaterialDetail: vi.fn(), authorizeMaterial: vi.fn(async () => ({ ok: true, message: "已授权本会话使用", credentialExposed: false as const })),
    deliverBasket: vi.fn(async () => ({ state: "queued" as const, message: "已投递到会话队列", targetSessionUid: "s1", itemCount: 1, requestId: "r", deduplicated: false })),
    listInbox: vi.fn(async () => ({ items: [], pendingCount: 0, notes: [] })), answerQuestion: vi.fn(),
    decideApproval: vi.fn(async () => ({ approvalId: "ap1", decision: "approved" as const, scope: "once" as const })),
    getArtifactSnapshot: vi.fn(), captureArtifactSnapshot: vi.fn(), reviewAnnotation: vi.fn(), listProjectSessions: vi.fn(async () => []),
  };
}
async function setup(over: Record<string, unknown> = {}) {
  const m = { ...mocks(), ...over } as ReturnType<typeof mocks>;
  resetLibraryStores();
  getLibraryStore("p1", { client: {
    snapshot: vi.fn(async () => ({ items: [], projects: [], members: [], supported: true, sources: [] })),
    mutate: vi.fn(async () => ({ saved: true as const, id: "x" })), source: vi.fn(async () => ({ title: "", text: "", truncated: false })),
    authorizeForSession: vi.fn(async () => ({ ok: true, message: "已授权本会话使用该凭据。", credentialExposed: false as const })),
  } as never });
  const store = createSidebarRailStore(m as unknown as RailClient, { uuid: () => "req-1" });
  await store.setSessionUid("s1");
  return { m, store };
}
const tab = (name: string) => screen.getByRole("button", { name: new RegExp(`^${name}`) });

describe("applySidebarRail 官方槽位挂载", () => {
  it("注册 pane.tab / pane.tab.title（同一 key），不覆盖官方 guide.entry 卡片并清理时全部取消", () => {
    const names: string[] = [];
    const unreg = vi.fn();
    const register = vi.fn(() => unreg);
    const inject = vi.fn((name: string, cb: () => () => void) => { names.push(name); const d = cb(); return () => { if (typeof d === "function") d(); }; });
    const tabRegister = vi.fn(() => () => {});
    const ctx = {
      slots: { inject, register }, effect: vi.fn(),
      get: vi.fn((name: string) => name === "sidebarRightTabs" ? { register: tabRegister } : undefined),
    };
    const cleanupFn = applySidebarRail(ctx as never, { client: mocks() as unknown as RailClient });
    expect(names).toEqual(["sidebar.right.pane.tab", "sidebar.right.pane.tab.title"]);
    const opts = register.mock.calls.map(call => (call as unknown[])[0] as Record<string, unknown>);
    expect(opts.map(o => o.name)).toEqual(["sidebar.right.pane.tab", "sidebar.right.pane.tab.title"]);
    expect(new Set(opts.map(o => o.key))).toEqual(new Set(["superfish-rail"]));
    expect(tabRegister).toHaveBeenCalledWith(expect.objectContaining({ id: "superfish-rail", kind: "superfish-rail" }));
    const tabDef = tabRegister.mock.calls[0]![0] as { guide?: Array<{ id: string; title: () => string }> };
    expect(tabDef.guide?.[0]?.id).toBe("open");
    expect(tabDef.guide?.[0]?.title()).toBe("SuperFish 项目助手");
    expect(document.querySelector("style[data-superfish-siderail]")).not.toBeNull();
    cleanupFn();
    expect(unreg).toHaveBeenCalledTimes(2);
    expect(document.querySelector("style[data-superfish-siderail]")).toBeNull();
  });
});

describe("SidebarRailView 分段与角标", () => {
  it("仅显示三个快速功能分段（项目资料/提示词便签/项目成果）切换正常，不显示待办按钮与角标", async () => {
    const { store } = await setup({ listInbox: vi.fn(async () => ({ items: [], pendingCount: 3, notes: [] })) });
    render(<SidebarRailView store={store} />);
    expect(screen.queryByRole("button", { name: /待办/ })).toBeNull();
    expect(tab("项目资料").getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByLabelText("资料分段")).toBeTruthy();
    fireEvent.click(tab("项目成果"));
    expect(screen.getByLabelText("成果分段")).toBeTruthy();
    expect(tab("项目成果").getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(tab("提示词便签"));
    expect(screen.getByLabelText("便签分段")).toBeTruthy();
    expect(screen.queryByLabelText("待办分段")).toBeNull();
  });
});

describe("便签分段", () => {
  it("速记跨分段保留，按会话隔离，中文选词不误发，停输自动保存且保存后续写同一条", async () => {
    const m = mocks();
    m.getContext.mockImplementation(async (uid: string) => ({ ...context, sessionUid: uid, hostSessionId: uid }));
    let created: RailNoteDto | null = null;
    m.createNote.mockImplementation(async (input: { body: string; title?: string; tags?: string[]; crossProject?: boolean; color?: RailNoteDto["color"] }) => {
      created = note({
        noteId: "n2", body: input.body, title: input.title ?? input.body, tags: [...(input.tags ?? [])],
        crossProject: input.crossProject ?? false, color: input.color ?? "yellow", baseRevision: 1,
      });
      return created;
    });
    m.listNotes.mockImplementation(async (uid: string) => ({
      items: uid === "s1" ? [note(), ...(created ? [created] : [])] : [],
      total: uid === "s1" ? (created ? 2 : 1) : 0,
    }));
    m.updateNote.mockImplementation(async (noteId: string, input: { baseRevision: number; patch: Partial<RailNoteDto> }) =>
      note({ ...input.patch, noteId, baseRevision: input.baseRevision + 1 }));
    const store = createSidebarRailStore(m as unknown as RailClient);
    await store.setSessionUid("s1");
    const ui = render(<SidebarRailView store={store} sessionCandidate="s1" />);
    const input = () => screen.getByLabelText("记一条便签") as HTMLTextAreaElement;
    const expandComposer = () => fireEvent.click(screen.getByTestId("notes-composer-toggle"));
    fireEvent.click(tab("提示词便签"));
    expandComposer();
    // 真实输入法组合期间不自动创建；Enter 不再充当手动保存键。
    fireEvent.compositionStart(input());
    fireEvent.change(input(), { target: { value: "纸上草稿" } });
    fireEvent.keyDown(input(), { key: "Enter", isComposing: true });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 800)); });
    expect(input().value).toBe("纸上草稿");
    expect(m.createNote).not.toHaveBeenCalled();
    fireEvent.compositionEnd(input());
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(m.createNote).not.toHaveBeenCalled();
    // 用户已选自动保存：无「保存便签」按钮；停止输入约 700ms 自动创建一次；保存后不清空，而是绑定同一条可续写。
    expect(screen.queryByRole("button", { name: "保存便签" })).toBeNull();
    expect(screen.queryByRole("button", { name: "保存" })).toBeNull();
    await waitFor(() => expect(m.createNote).toHaveBeenCalledTimes(1));
    expect(m.createNote).toHaveBeenCalledWith({ sessionUid: "s1", body: "纸上草稿", tags: [], crossProject: false, color: "yellow" });
    expect(await screen.findByText("已保存到便签")).toBeTruthy();
    expect(input().value).toBe("纸上草稿");
    expect(store.getState().notes.dirtyIds).toEqual([]);
    // 跨分段保留草稿/正文：切到成果再回来仍在，且不重复创建。
    fireEvent.click(tab("项目成果"));
    fireEvent.click(tab("提示词便签"));
    expandComposer();
    expect(input().value).toBe("纸上草稿");
    expect(m.createNote).toHaveBeenCalledTimes(1);
    // 按会话隔离：另一会话不串入草稿，回到 s1 草稿与绑定仍在。
    for (const uid of ["s2", "s1"]) {
      ui.rerender(<SidebarRailView store={store} sessionCandidate={uid} />);
      await waitFor(() => expect(store.getState().context?.sessionUid).toBe(uid));
      fireEvent.click(tab("提示词便签"));
      expandComposer();
      expect(input().value).toBe(uid === "s1" ? "纸上草稿" : "");
    }
    expect(m.createNote).toHaveBeenCalledTimes(1);
    // 回到原会话继续输入：自动更新同一条便签（带新 baseRevision 链路），不重复新建、不清空。
    fireEvent.change(input(), { target: { value: "纸上草稿续写" } });
    await waitFor(() => expect(m.updateNote).toHaveBeenCalledWith("n2", {
      baseRevision: 1,
      patch: { title: "纸上草稿续写", body: "纸上草稿续写", tags: [], color: "yellow", crossProject: false },
    }));
    expect(await screen.findByText("已保存到便签")).toBeTruthy();
    expect(input().value).toBe("纸上草稿续写");
    expect(m.createNote).toHaveBeenCalledTimes(1);
    expect(m.updateNote).toHaveBeenCalledTimes(1);
  });
  it("宿主换会话和回到当前都需确认，取消后草稿仍在原会话", async () => {
    const store = createSidebarRailStore(mocks() as unknown as RailClient);
    await store.setSessionUid("s1");
    const ui = render(<SidebarRailView store={store} sessionCandidate="s1" />);
    fireEvent.click(tab("提示词便签"));
    const card = screen.getByLabelText("便签-n1");
    const field = () => within(card).queryByLabelText("便签正文-n1");
    if (!field()) fireEvent.click(card.querySelector(".sfr-note-summary")!);
    fireEvent.change(field()!, { target: { value: "我还没写完" } });
    ui.rerender(<SidebarRailView store={store} sessionCandidate="next" />);
    expect(screen.getByRole("alertdialog")).toBeTruthy();
    fireEvent.click(within(screen.getByRole("alertdialog")).getByText("取消"));
    fireEvent.click(screen.getByText("回到当前"));
    fireEvent.keyDown(screen.getByRole("alertdialog"), { key: "Escape" });
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(store.getState().sessionUid).toBe("s1");
    expect((field() as HTMLTextAreaElement).value).toBe("我还没写完");
  });

  it("编辑正文失焦自动保存带正确 baseRevision；转发打开统一弹窗带当前正文；切允许伙伴参考调更新；已删除点恢复调 restore", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ ok: true, data: [] }) })));
    const m = mocks();
    m.updateNote.mockResolvedValueOnce(note({ body: "改过的", baseRevision: 2, librarySync: "synced" }))
      .mockResolvedValueOnce(note({ body: "改过的", shareWithBot: true, baseRevision: 3 }));
    const store = createSidebarRailStore(m as unknown as RailClient, { uuid: () => "req-1" });
    await store.setSessionUid("s1");
    render(<SidebarRailView store={store} />);
    fireEvent.click(tab("提示词便签"));
    const card = screen.getByLabelText("便签-n1");
    fireEvent.click(card.querySelector(".sfr-note-summary")!);
    const textarea = within(card).getByLabelText("便签正文-n1") as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "改过的" } });
    expect(store.getState().notes.dirtyIds).toContain("n1");
    expect(within(card).getByText("未保存")).toBeTruthy();
    // 用户已选自动保存：编辑区不再有「保存」按钮；离开整个编辑区立即写回，带正确 baseRevision。
    expect(within(card).queryByRole("button", { name: "保存" })).toBeNull();
    expect(within(card).queryByRole("button", { name: "保存便签" })).toBeNull();
    fireEvent.blur(textarea, { relatedTarget: document.body });
    await waitFor(() => expect(m.updateNote).toHaveBeenCalledWith("n1", { baseRevision: 1, patch: { body: "改过的" } }));
    await waitFor(() => expect(store.getState().notes.items[0].baseRevision).toBe(2));
    expect(textarea.value).toBe("改过的");
    expect(store.getState().notes.dirtyIds).toEqual([]);
    // 旧的「发回来源会话」「发到当前查看会话」「加入引用篮」已移除；统一走真实转发弹窗，不自动发消息、不进入引用篮。
    for (const oldName of ["发回来源会话", "发到当前查看会话", "加入引用篮"]) {
      expect(within(card).queryByRole("button", { name: oldName })).toBeNull();
    }
    expect(card.textContent).not.toMatch(/引用篮|引用栏/);
    fireEvent.click(within(card).getByRole("button", { name: "转发" }));
    const dialog = await screen.findByTestId("session-forward-dialog");
    expect(within(dialog).getByText("转到会话")).toBeTruthy();
    const sourceCard = within(dialog).getByTestId("session-forward-source-card");
    expect(sourceCard.textContent).toContain("来源：标题");
    expect(sourceCard.textContent).toContain("标题");
    expect(sourceCard.textContent).toContain("改过的");
    expect(within(dialog).getByTestId("session-forward-draft").textContent).toContain("发送到对话框");
    expect(m.sendNote).not.toHaveBeenCalled();
    expect(m.deliverBasket).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "关闭" }));
    await waitFor(() => expect(screen.queryByTestId("session-forward-dialog")).toBeNull());
    fireEvent.click(within(card).getByRole("checkbox", { name: "允许伙伴参考" }));
    await waitFor(() => expect(m.updateNote).toHaveBeenLastCalledWith("n1", { baseRevision: 2, patch: { shareWithBot: true } }));
    m.listNotes.mockResolvedValue({ items: [note({ deletedAt: TS })], total: 1 });
    fireEvent.click(screen.getByLabelText("已删除"));
    await waitFor(() => expect(screen.getByLabelText("已删便签-n1")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "恢复" }));
    await waitFor(() => expect(m.restoreNote).toHaveBeenCalledWith("n1", 1));
  });

  it("librarySync failed 显示未完成而不谎称已同步；自动保存失败保留草稿不假报成功且重试可恢复", async () => {
    const m = mocks();
    m.updateNote.mockResolvedValueOnce(note({ body: "超长内容", baseRevision: 2, librarySync: "failed" }));
    const store = createSidebarRailStore(m as unknown as RailClient, { uuid: () => "req-1" });
    await store.setSessionUid("s1");
    render(<SidebarRailView store={store} />);
    fireEvent.click(tab("提示词便签"));
    const card = screen.getByLabelText("便签-n1");
    fireEvent.click(card.querySelector(".sfr-note-summary")!);
    const textarea = within(card).getByLabelText("便签正文-n1") as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "超长内容" } });
    // 无手动保存按钮；离开编辑区立即自动保存：保存成功但同步失败时如实显示未完成。
    expect(within(card).queryByRole("button", { name: "保存" })).toBeNull();
    fireEvent.blur(textarea, { relatedTarget: document.body });
    expect(await screen.findByText("已保存到便签，但同步到项目资料未完成")).toBeTruthy();
    expect(screen.queryByText("已进项目资料")).toBeNull();
    expect(store.getState().notes.dirtyIds).toEqual([]);
    // 自动保存失败：保留草稿、明确报错，绝不谎称已保存；手动重试真实成功后才显示已保存。
    m.updateNote.mockRejectedValueOnce(new Error("写入失败"));
    fireEvent.change(textarea, { target: { value: "失败也要保住" } });
    fireEvent.blur(textarea, { relatedTarget: document.body });
    expect(await screen.findByText("保存失败，草稿已保留。")).toBeTruthy();
    expect(screen.getByText("写入失败")).toBeTruthy();
    expect(textarea.value).toBe("失败也要保住");
    expect(store.getState().notes.drafts.n1?.body).toBe("失败也要保住");
    expect(store.getState().notes.dirtyIds).toContain("n1");
    expect(screen.queryByText("已进项目资料")).toBeNull();
    await waitFor(() => expect(m.updateNote).toHaveBeenCalledTimes(2));
    m.updateNote.mockResolvedValueOnce(note({ body: "失败也要保住", baseRevision: 3, librarySync: "synced" }));
    fireEvent.click(screen.getByRole("button", { name: "重试保存" }));
    await waitFor(() => expect(m.updateNote).toHaveBeenLastCalledWith("n1", { baseRevision: 2, patch: { body: "失败也要保住" } }));
    await waitFor(() => expect(store.getState().notes.dirtyIds).toEqual([]));
    expect(await screen.findByText("已进项目资料")).toBeTruthy();
    expect(screen.queryByText("保存失败，草稿已保留。")).toBeNull();
    expect(textarea.value).toBe("失败也要保住");
  });
});

describe("资料分段", () => {
  it("凭据项只显示元信息且可授权；非凭据点展开正文但不渲染引用篮入口", async () => {
    const base = { version: 1, account: "", note: "", links: [], source: "owner", sessionId: null, botId: null, updatedAt: TS };
    const snapshot = { projects: [], members: [], supported: true, sources: [], items: [
      { ...base, id: "c1", kind: "credential", title: "数据库口令", location: "保险柜", environment: "生产", state: "active" },
      { ...base, id: "m1", kind: "document", title: "项目规范", location: "资料库", note: "规范预览", environment: "", state: "active" },
    ] };
    const lib = {
      snapshot: vi.fn(async () => snapshot), mutate: vi.fn(async () => ({ saved: true as const, id: "x" })),
      source: vi.fn(async () => ({ title: "项目规范", text: "规范正文", truncated: false })),
      authorizeForSession: vi.fn(async () => ({ ok: true, message: "已授权本会话使用该凭据。", credentialExposed: false as const })),
    };
    const m = mocks();
    resetLibraryStores(); getLibraryStore("p1", { client: lib as never });
    const store = createSidebarRailStore(m as unknown as RailClient, { uuid: () => "req-1" });
    await store.setSessionUid("s1");
    render(<SidebarRailView store={store} />);
    fireEvent.click(tab("项目资料"));
    await screen.findByText("数据库口令");
    const credCard = screen.getByLabelText("资料-c1");
    fireEvent.click(credCard.querySelector(".sfr-material-head")!);
    expect(credCard.textContent).toContain("凭据仅显示元信息，可在上方授权本会话使用。");
    expect(within(credCard).getByRole("button", { name: "授权本会话使用" })).toBeTruthy();
    expect(within(credCard).queryByRole("button", { name: "加入引用篮" })).toBeNull();
    expect(screen.queryByText(/密码|secret|口令明文/)).toBeNull();
    fireEvent.click(within(credCard).getByRole("button", { name: "授权本会话使用" }));
    await waitFor(() => expect(lib.authorizeForSession).toHaveBeenCalledWith("c1", "s1"));
    expect(await screen.findByText("已授权本会话使用该凭据。")).toBeTruthy();
    const docCard = screen.getByLabelText("资料-m1");
    fireEvent.click(docCard.querySelector(".sfr-material-head")!);
    await waitFor(() => expect(lib.source).toHaveBeenCalledWith("m1"));
    expect(await within(docCard).findByText("规范正文")).toBeTruthy();
    expect(within(docCard).queryByRole("button", { name: "加入引用篮" })).toBeNull();
    expect(screen.queryByLabelText("引用篮")).toBeNull();
    expect(screen.queryByText(/加入引用篮|引用篮|引用栏/)).toBeNull();
    expect(store.getState().basket.items).toHaveLength(0);
    expect(m.deliverBasket).not.toHaveBeenCalled();
  });
});

describe("右栏去除待办分段（IN-2026-12-27-021）", () => {
  it("即使存在待审批项与新待办提示，右栏也不渲染待办入口、待办面板或待办数读不到提示", async () => {
    const { store } = await setup({ listInbox: vi.fn(async () => ({ items: [], pendingCount: 2, notes: [] })) });
    render(<SidebarRailView store={store} />);
    expect(screen.queryByRole("button", { name: /待办/ })).toBeNull();
    expect(screen.queryByLabelText("待办分段")).toBeNull();
    expect(screen.queryByText(/有 \d+ 个新待办/)).toBeNull();
    expect(screen.queryByText("待办数暂时读不到")).toBeNull();
  });
});

describe("会话重绑（O2）", () => {
  it("sessionCandidate 从 A 变 B 时调用 setSessionUid(B) 并加载 B 的会话数据", async () => {
    const m = mocks();
    const ctxA = { ...context, sessionUid: "uA", hostSessionId: "host-A", sessionTitle: "会话A" };
    const ctxB = { ...context, sessionUid: "uB", hostSessionId: "host-B", sessionTitle: "会话B" };
    m.getContext.mockImplementation(async (uid: string) => uid === "host-A" ? ctxA : uid === "host-B" ? ctxB : context);
    const store = createSidebarRailStore(m as unknown as RailClient, { uuid: () => "req-1" });
    const spy = vi.spyOn(store, "setSessionUid");
    const view = render(<SidebarRailView store={store} sessionCandidate="host-A" />);
    await waitFor(() => expect(store.getState().context?.sessionTitle).toBe("会话A"));
    expect(spy).toHaveBeenCalledWith("host-A", { autoCandidate: true });
    spy.mockClear();
    view.rerender(<SidebarRailView store={store} sessionCandidate="host-B" />);
    await waitFor(() => expect(store.getState().context?.sessionTitle).toBe("会话B"));
    expect(spy).toHaveBeenCalledWith("host-B", { autoCandidate: true });
    expect(m.listInbox).toHaveBeenCalledWith("uB", "session");
    expect(store.getState().sessionUid).toBe("uB");
  });
});

describe("指南卡与重复挂载（O3/Y1）", () => {
  it("不注册自定义 sidebar.right.tab.guide.entry 覆盖组件，让宿主使用官方 EntryBox 标准卡片回退", () => {
    const registered: Array<{ options: Record<string, unknown>; component: unknown }> = [];
    const register = vi.fn((options: Record<string, unknown>, component: unknown) => { registered.push({ options, component }); return vi.fn(); });
    const inject = vi.fn((_name: string, cb: () => () => void) => { const d = cb(); return () => { if (typeof d === "function") d(); }; });
    const ctx = { slots: { inject, register }, effect: vi.fn(), get: vi.fn(() => undefined) };
    const dispose = applySidebarRail(ctx as never, { client: mocks() as unknown as RailClient });
    expect(registered.some(item => item.options.name === "sidebar.right.tab.guide.entry")).toBe(false);
    expect(registered.map(item => item.options.name)).toEqual(["sidebar.right.pane.tab", "sidebar.right.pane.tab.title"]);
    dispose();
  });

  it("连续两次 applySidebarRail 同 ctx 不重复注册不抛错，先释放一个不拆样式与槽位，第三次重新正常挂载", () => {
    const unreg = vi.fn();
    const seen = new Set<string>();
    const register = vi.fn((options: Record<string, unknown>) => {
      const key = `${String(options.name)}:${String(options.key)}`;
      if (seen.has(key)) throw new Error("slot occupied");
      seen.add(key);
      return unreg;
    });
    const inject = vi.fn((_name: string, cb: () => () => void) => { const d = cb(); return () => { if (typeof d === "function") d(); }; });
    const ctx = { slots: { inject, register }, effect: vi.fn(), get: vi.fn(() => undefined) };
    const first = applySidebarRail(ctx as never, { client: mocks() as unknown as RailClient });
    const second = applySidebarRail(ctx as never, { client: mocks() as unknown as RailClient });
    expect(inject).toHaveBeenCalledTimes(2);
    expect(register).toHaveBeenCalledTimes(2);
    expect(document.querySelector("style[data-superfish-siderail]")).not.toBeNull();
    first();
    expect(unreg).not.toHaveBeenCalled();
    expect(document.querySelector("style[data-superfish-siderail]")).not.toBeNull();
    second();
    expect(unreg).toHaveBeenCalledTimes(2);
    expect(document.querySelector("style[data-superfish-siderail]")).toBeNull();
    expect(() => { first(); second(); }).not.toThrow();
    seen.clear();
    const third = applySidebarRail(ctx as never, { client: mocks() as unknown as RailClient });
    expect(inject).toHaveBeenCalledTimes(4);
    expect(register).toHaveBeenCalledTimes(4);
    expect(document.querySelector("style[data-superfish-siderail]")).not.toBeNull();
    third();
    expect(document.querySelector("style[data-superfish-siderail]")).toBeNull();
    expect(unreg).toHaveBeenCalledTimes(4);
  });
});

describe("发送状态与统一转发（Y2/Y3）", () => {
  it("lastSentStatus failed 显示 发送失败（可重试），queued 显示 已提交排队中", async () => {
    const failed = note({ noteId: "n1", lastSentStatus: "failed", lastSentAt: TS });
    const queued = note({ noteId: "n2", lastSentStatus: "queued", lastSentAt: TS });
    const { store } = await setup({ listNotes: vi.fn(async () => ({ items: [failed, queued], total: 2 })) });
    render(<SidebarRailView store={store} />);
    fireEvent.click(tab("提示词便签"));
    fireEvent.click(screen.getByLabelText("便签-n1").querySelector(".sfr-note-summary")!);
    expect(await screen.findByText(/发送失败（可重试）/)).toBeTruthy();
    fireEvent.click(screen.getByLabelText("便签-n2").querySelector(".sfr-note-summary")!);
    expect(screen.getByText(/已提交排队中/)).toBeTruthy();
  });

  it("便签「转发」打开统一转发弹窗并带当前便签正文（不再加入引用篮）", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ ok: true, data: [] }) })));
    const n = note({ noteId: "note_test_1", title: "测试便签", body: "便签正文" });
    const { m, store } = await setup({ listNotes: vi.fn(async () => ({ items: [n], total: 1 })) });
    render(<SidebarRailView store={store} />);
    fireEvent.click(tab("提示词便签"));
    const card = screen.getByLabelText("便签-note_test_1");
    fireEvent.click(card.querySelector(".sfr-note-summary")!);
    expect(within(card).queryByRole("button", { name: "加入引用篮" })).toBeNull();
    expect(within(card).queryByRole("button", { name: "发回来源会话" })).toBeNull();
    expect(within(card).queryByRole("button", { name: "发到当前查看会话" })).toBeNull();
    expect(card.textContent).not.toMatch(/引用篮|引用栏/);
    fireEvent.click(within(card).getByRole("button", { name: "转发" }));
    const dialog = await screen.findByTestId("session-forward-dialog");
    expect(within(dialog).getByText("转到会话")).toBeTruthy();
    const sourceCard = within(dialog).getByTestId("session-forward-source-card");
    expect(sourceCard.textContent).toContain("来源：测试便签");
    expect(sourceCard.textContent).toContain("测试便签");
    expect(sourceCard.textContent).toContain("便签正文");
    expect(within(dialog).getByTestId("session-forward-draft").textContent).toContain("发送到对话框");
    expect(store.getState().basket.items).toHaveLength(0);
    expect(m.deliverBasket).not.toHaveBeenCalled();
  });

  it("成果版本「转发」与「转发批注」打开统一弹窗并带对应内容（不再加入引用篮）", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ ok: true, data: [] }) })));
    const version = { deliveryId: "od_test_1", versionLabel: "v1", title: "方案稿", kind: "document", uri: "", summary: "摘要", createdAt: TS, previewKind: "text" };
    const outcome = { outcomeId: "out_test_1", name: "成果甲", status: "review", updatedAt: TS, versions: [version] };
    const { m, store } = await setup({ listOutcomes: vi.fn(async () => ({ items: [outcome], total: 1, filter: "review" })) });
    render(<SidebarRailView store={store} />);
    fireEvent.click(tab("项目成果"));
    const card = await screen.findByLabelText("成果-out_test_1");
    fireEvent.click(card.querySelector(".sfr-outcome-row")!);
    expect(within(card).queryByRole("button", { name: "加入引用篮" })).toBeNull();
    expect(card.textContent).not.toMatch(/引用篮|引用栏/);
    fireEvent.click(within(card).getByRole("button", { name: "转发" }));
    let dialog = await screen.findByTestId("session-forward-dialog");
    let sourceCard = within(dialog).getByTestId("session-forward-source-card");
    expect(sourceCard.textContent).toContain("来源：成果 · 方案稿");
    expect(sourceCard.textContent).toContain("v1 · 方案稿");
    expect(sourceCard.textContent).toContain("摘要");
    expect(within(dialog).getByTestId("session-forward-draft").textContent).toContain("发送到对话框");
    fireEvent.click(within(dialog).getByRole("button", { name: "关闭" }));
    await waitFor(() => expect(screen.queryByTestId("session-forward-dialog")).toBeNull());
    // 写批注 → 转发批注：同样走真实弹窗，不再进入引用篮。
    const details = card.querySelector("details.sfr-annotation-input") as HTMLDetailsElement;
    details.open = true;
    const commentBox = within(card).getByLabelText("批注-od_test_1") as HTMLTextAreaElement;
    expect(within(card).queryByRole("button", { name: "将批注意见加入引用篮" })).toBeNull();
    fireEvent.change(commentBox, { target: { value: "这条批注需要转发给伙伴" } });
    fireEvent.click(within(card).getByRole("button", { name: "转发批注" }));
    dialog = await screen.findByTestId("session-forward-dialog");
    sourceCard = within(dialog).getByTestId("session-forward-source-card");
    expect(sourceCard.textContent).toContain("来源：批注 · v1");
    expect(sourceCard.textContent).toContain("这条批注需要转发给伙伴");
    expect(store.getState().basket.items).toHaveLength(0);
    expect(m.deliverBasket).not.toHaveBeenCalled();
  });
});

describe("样式字号", () => {
  it("新增样式表所有 font-size 均 >=15px，无 11/12/13/14px", () => {
    const sizes = [...sidebarRailCss.matchAll(/font-size\s*:\s*(\d+)px/g)].map(match => Number(match[1]));
    expect(sizes.length).toBeGreaterThan(8);
    expect(Math.min(...sizes)).toBeGreaterThanOrEqual(15);
    const files = ["view.tsx", "tabs-inbox-materials.tsx", "tabs-outcomes.tsx", "notes-pane.tsx", "index.tsx", "materials-workbench.tsx"];
    const here = dirname(fileURLToPath(import.meta.url));
    for (const file of files) {
      const text = readFileSync(join(here, "..", "src", "client", "sidebar-rail", file), "utf8");
      for (const match of text.matchAll(/fontSize:\s*(\d+)/g)) expect(Number(match[1])).toBeGreaterThanOrEqual(15);
    }
  });
});
