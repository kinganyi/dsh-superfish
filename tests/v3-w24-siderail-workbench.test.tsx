// @vitest-environment jsdom
/** W24 sidebar-rail 3.0: tab order/default, per-session tab memory, materials workbench from library-core. */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RAIL_TABS, SidebarRailView } from "../src/client/sidebar-rail/view.tsx";
import { createSidebarRailStore } from "../src/client/sidebar-rail/store.ts";
import { clearRememberedViewTabs } from "../src/client/sidebar-rail/state.ts";
import { getLibraryStore, resetLibraryStores } from "../src/client/library-core/store.ts";
import type { RailClient } from "../src/client/sidebar-rail/client.ts";
import type { RailContextDto } from "../src/shared/sidebar-rail-contract.ts";

afterEach(() => { cleanup(); clearRememberedViewTabs(); resetLibraryStores(); });
const TS = "2026-12-27T10:00:00.000Z";
const context: RailContextDto = {
  sessionUid: "s1", hostSessionId: "h1", sessionTitle: "会话一", projectId: "p1", projectName: "项目一",
  botId: "b1", botName: "小鲸", role: "worker", roleLabel: "执行", streamId: "st1", executorLabel: "本机",
  mountedFunctions: [], pendingCount: 0,
};
function mocks(over: Record<string, unknown> = {}) {
  return {
    getContext: vi.fn(async () => context), getContextReceipt: vi.fn(), listFunctions: vi.fn(async () => ({ items: [] })),
    mountFunction: vi.fn(), unmountFunction: vi.fn(), listOutcomes: vi.fn(async () => ({ items: [], total: 0, filter: "review" as const })),
    listNotes: vi.fn(async () => ({ items: [], total: 0 })), createNote: vi.fn(), updateNote: vi.fn(), deleteNote: vi.fn(), restoreNote: vi.fn(), sendNote: vi.fn(),
    syncNotes: vi.fn(), searchMaterials: vi.fn(), getMaterialDetail: vi.fn(), authorizeMaterial: vi.fn(),
    deliverBasket: vi.fn(async () => ({ state: "queued" as const, message: "已投递到会话队列", targetSessionUid: "s1", itemCount: 1, requestId: "r", deduplicated: false })),
    listInbox: vi.fn(async () => ({ items: [], pendingCount: 0, notes: [] })), answerQuestion: vi.fn(), decideApproval: vi.fn(),
    getArtifactSnapshot: vi.fn(), captureArtifactSnapshot: vi.fn(), reviewAnnotation: vi.fn(), listProjectSessions: vi.fn(async () => []),
    ...over,
  };
}
type Item = Record<string, unknown> & { id: string; kind: string; title: string; state: string; version: number; links: unknown[] };
function item(patch: Partial<Item>): Item {
  return { id: "m0", kind: "document", title: "资料", location: "", account: "", note: "", environment: "", state: "active", version: 1,
    source: "owner", sessionId: null, botId: null, updatedAt: TS, links: [], ...patch } as Item;
}

describe("W24 侧栏顺序、默认页签与会话记忆", () => {
  it("TABS 仅含 项目资料→提示词便签→项目成果 三项（无待办），首次默认项目资料", async () => {
    expect(RAIL_TABS.map(t => t.label)).toEqual(["项目资料", "提示词便签", "项目成果"]);
    expect(RAIL_TABS.map(t => t.key)).toEqual(["materials", "notes", "outcomes"]);
    const store = createSidebarRailStore(mocks() as unknown as RailClient, { uuid: () => "req-1" });
    await store.setSessionUid("s1");
    expect(store.getState().viewTab).toBe("materials");
  });

  it("同一 sessionUid 重开记住上次手动页签；换会话回默认资料，不继承上一个会话的草稿/篮子", async () => {
    const m = mocks();
    const s1 = createSidebarRailStore(m as unknown as RailClient, { uuid: () => "r1" });
    await s1.setSessionUid("s1");
    s1.setViewTab("notes");
    const again = createSidebarRailStore(m as unknown as RailClient, { uuid: () => "r2" });
    await again.setSessionUid("s1");
    expect(again.getState().viewTab).toBe("notes");
    const s2ctx = { ...context, sessionUid: "s2", hostSessionId: "h2", sessionTitle: "会话二" };
    m.getContext.mockImplementation(async (uid: string) => uid === "s2" ? s2ctx : context);
    await again.setSessionUid("s2");
    expect(again.getState().viewTab).toBe("materials");
    expect(again.getState().notes.drafts).toEqual({});
    expect(again.getState().basket.items).toEqual([]);
  });
});

describe("W24 资料工作台：library-core snapshot / 全类筛选 / 行内收录忽略 / 凭据授权", () => {
  it("顶行计数、待确认提示、8 类含凭据、行内收录忽略走 library-core.mutate", async () => {
    let snap = { items: [
      item({ id: "p1", title: "待确认文档", state: "pending", kind: "document" }),
      item({ id: "a1", title: "在用文件", state: "active", kind: "document" }),
    ], projects: [], members: [], supported: true, sources: [] };
    const lib = { snapshot: vi.fn(async () => snap), mutate: vi.fn(async (m: { action: string; id?: string }) => {
      snap = { ...snap, items: snap.items.map(x => x.id === m.id ? { ...x, state: m.action === "accept" ? "active" : "ignored" } : x) };
      return { saved: true as const, id: m.id ?? "" };
    }), source: vi.fn(async () => ({ title: "", text: "", truncated: false })),
    authorizeForSession: vi.fn(async () => ({ ok: true, message: "已授权本会话使用该凭据。", credentialExposed: false as const })) };
    resetLibraryStores(); getLibraryStore("p1", { client: lib as never });
    const store = createSidebarRailStore(mocks() as unknown as RailClient, { uuid: () => "r" });
    await store.setSessionUid("s1");
    render(<SidebarRailView store={store} />);
    // IN-020 默认状态「在用」：待确认不在首屏，仍可通过筛选主动切到待确认。
    await screen.findByText("在用文件");
    expect(screen.queryByText("待确认文档")).toBeNull();
    expect(screen.getByText(/有 1 条待确认资料/)).toBeTruthy();
    fireEvent.click(screen.getByLabelText("筛选项目资料"));
    expect(screen.getByRole("button", { name: /全部 2/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /待确认 1/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /在用 1/ }).getAttribute("aria-pressed")).toBe("true");
    for (const label of ["全部", "账号与密钥", "设备与连接", "工作区与路径", "开发依赖", "文档与记忆", "项目产出", "服务与网站", "其他资料"]) {
      expect(screen.getByRole("button", { name: label })).toBeTruthy();
    }
    fireEvent.click(screen.getByRole("button", { name: /待确认 1/ }));
    const pendingCard = await screen.findByLabelText("资料-p1");
    fireEvent.click(within(pendingCard).getByRole("button", { name: "收录" }));
    await waitFor(() => expect(lib.mutate).toHaveBeenCalledWith(expect.objectContaining({ action: "accept", id: "p1" })));
    await waitFor(() => expect(screen.queryByText("待确认文档")).toBeNull());
    expect(store.getState().viewTab).toBe("materials");
  });

  it("凭据项只显示元信息，不泄露明文，可授权本会话使用；非凭据可展开正文但不提供引用篮入口", async () => {
    const snap = { items: [
      item({ id: "c1", kind: "credential", title: "数据库口令", state: "active", location: "保险柜" }),
      item({ id: "m1", kind: "document", title: "项目规范", state: "active", note: "规范预览" }),
    ], projects: [], members: [], supported: true, sources: [] };
    const lib = { snapshot: vi.fn(async () => snap), mutate: vi.fn(async () => ({ saved: true as const, id: "x" })),
      source: vi.fn(async () => ({ title: "项目规范", text: "规范正文", truncated: false })),
      authorizeForSession: vi.fn(async () => ({ ok: true, message: "已授权本会话使用该凭据。", credentialExposed: false as const })) };
    resetLibraryStores(); getLibraryStore("p1", { client: lib as never });
    const m = mocks();
    const store = createSidebarRailStore(m as unknown as RailClient, { uuid: () => "r" });
    await store.setSessionUid("s1");
    render(<SidebarRailView store={store} />);
    await screen.findByText("数据库口令");
    const cred = screen.getByLabelText("资料-c1");
    fireEvent.click(cred.querySelector(".sfr-material-head")!);
    expect(cred.textContent).toContain("凭据仅显示元信息，可在上方授权本会话使用。");
    expect(within(cred).getByRole("button", { name: "授权本会话使用" })).toBeTruthy();
    expect(within(cred).queryByRole("button", { name: "加入引用篮" })).toBeNull();
    expect(cred.textContent).not.toMatch(/引用篮|引用栏/);
    expect(lib.source).not.toHaveBeenCalled();
    fireEvent.click(within(cred).getByRole("button", { name: "授权本会话使用" }));
    await waitFor(() => expect(lib.authorizeForSession).toHaveBeenCalledWith("c1", "s1"));
    expect(await screen.findByText("已授权本会话使用该凭据。")).toBeTruthy();
    const doc = screen.getByLabelText("资料-m1");
    fireEvent.click(doc.querySelector(".sfr-material-head")!);
    await waitFor(() => expect(lib.source).toHaveBeenCalledWith("m1"));
    expect(await screen.findByText("规范正文")).toBeTruthy();
    expect(within(doc).queryByRole("button", { name: "加入引用篮" })).toBeNull();
    expect(screen.queryByLabelText("引用篮")).toBeNull();
    expect(screen.queryByText(/加入引用篮|引用篮|引用栏/)).toBeNull();
    expect(store.getState().basket.items).toHaveLength(0);
    expect(m.deliverBasket).not.toHaveBeenCalled();
  });

  it("多词 AND 搜索与类别筛选走共享 matchesLibraryItem", async () => {
    const snap = { items: [item({ id: "a", title: "项目规范 上册", location: "甲库" }), item({ id: "b", title: "项目规范 下册", location: "乙库" })],
      projects: [], members: [], supported: true, sources: [] };
    const lib = { snapshot: vi.fn(async () => snap), mutate: vi.fn(async () => ({ saved: true as const, id: "x" })),
      source: vi.fn(async () => ({ title: "", text: "", truncated: false })), authorizeForSession: vi.fn() };
    resetLibraryStores(); getLibraryStore("p1", { client: lib as never });
    const store = createSidebarRailStore(mocks() as unknown as RailClient, { uuid: () => "r" });
    await store.setSessionUid("s1");
    render(<SidebarRailView store={store} />);
    await screen.findByText("项目规范 上册");
    fireEvent.change(screen.getByLabelText("搜索资料"), { target: { value: "项目 上册" } });
    expect(screen.getByText("项目规范 上册")).toBeTruthy();
    expect(screen.queryByText("项目规范 下册")).toBeNull();
  });
});

describe("W24 顶部窄条：会话切换确认、查看其他会话提示", () => {
  it("顶部不再渲染伙伴详情入口（无 .sfr-partner-link/.sfr-thread），仅保留 .sfr-scope-button 并可打开会话选择器", async () => {
    const receipt = { basis: "current_configured_sources", note: "当前可用来源说明", generatedAt: TS,
      items: [{ kind: "function", id: "f1", title: "职能甲", detail: "职能详情" }], memorySummary: { count: 2, titles: [] } };
    const withFn = { ...context, mountedFunctions: [{ functionId: "f1", title: "职能甲" }] };
    const m = mocks({ getContextReceipt: vi.fn(async () => receipt), getContext: vi.fn(async () => withFn) });
    const store = createSidebarRailStore(m as unknown as RailClient, { uuid: () => "r" });
    await store.setSessionUid("s1");
    render(<SidebarRailView store={store} />);
    const root = screen.getByTestId("sidebar-rail");
    expect(root.querySelectorAll(".sfr-partner-link")).toHaveLength(0);
    expect(root.querySelectorAll(".sfr-thread")).toHaveLength(0);
    expect(screen.queryByLabelText("伙伴详情")).toBeNull();
    expect(screen.queryByRole("button", { name: "小鲸" })).toBeNull();
    expect(screen.queryByText(/岗位：执行/)).toBeNull();
    expect(screen.queryByText(/职能甲/)).toBeNull();
    expect(screen.queryByText(/当前可用来源说明/)).toBeNull();
    expect(m.getContextReceipt).not.toHaveBeenCalled();
    const topbar = root.querySelector(".sfr-topbar") as HTMLElement;
    expect(topbar).toBeTruthy();
    expect(topbar.textContent).toContain("项目一");
    expect(topbar.textContent).not.toContain("小鲸");
    expect(topbar.textContent).not.toContain("会话一");
    const buttons = within(topbar).getAllByRole("button");
    expect(buttons).toHaveLength(2);
    const scope = buttons[0]!;
    expect(scope.className).toContain("sfr-scope-button");
    expect(scope.getAttribute("aria-expanded")).toBe("false");
    expect(scope.querySelector("svg.sf-orca-logo")).toBeTruthy();
    expect(within(topbar).getByTestId("sf-github-star-trigger-rail")).toBeTruthy();
    fireEvent.click(scope);
    expect(scope.getAttribute("aria-expanded")).toBe("true");
    expect(root.querySelector(".sfr-session-picker")?.getAttribute("aria-label")).toBe("选择要查看的会话");
    expect(screen.getByLabelText("资料分段")).toBeTruthy();
  });

  it("有未保存草稿时切换会话先确认；切换后显示查看其他会话并可回到当前", async () => {
    const c2 = { ...context, sessionUid: "s2", hostSessionId: "h2", sessionTitle: "会话二" };
    const m = mocks();
    m.getContext.mockImplementation(async (uid: string) => uid === "s2" ? c2 : context);
    const options = [{ sessionUid: "s2", hostSessionId: "h2", title: "会话二", botName: "伙伴二", projectId: "p1", projectName: "项目一" }];
    const store = createSidebarRailStore(m as unknown as RailClient, { uuid: () => "r" });
    await store.setSessionUid("s1");
    render(<SidebarRailView store={store} sessionCandidate="h1" listSessionOptions={async () => options} />);
    store.editNoteLocal("n1", { body: "草稿" });
    await waitFor(() => expect(screen.getAllByRole("button").some(b => b.className.includes("sfr-scope-button"))).toBe(true));
    fireEvent.click(screen.getAllByRole("button").find(b => b.className.includes("sfr-scope-button"))!);
    fireEvent.click(await screen.findByRole("button", { name: /会话二/ }));
    expect(screen.getByRole("alertdialog")).toBeTruthy();
    expect(store.getState().sessionUid).toBe("s1");
    fireEvent.click(screen.getByRole("button", { name: "放弃并切换" }));
    await waitFor(() => expect(store.getState().sessionUid).toBe("s2"));
    expect(screen.getByText("查看其他会话")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "回到当前" }));
    await waitFor(() => expect(store.getState().sessionUid).toBe("s1"));
  });
});
