// @vitest-environment jsdom
/** Sidebar rail R2 UI: applySidebarRail slots, SidebarRailView tabs and pane interactions. */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applySidebarRail, SidebarRailView } from "../src/client/sidebar-rail/index.tsx";
import { createSidebarRailStore } from "../src/client/sidebar-rail/store.ts";
import { sidebarRailCss } from "../src/client/sidebar-rail/styles.ts";
import { clearRememberedViewTabs } from "../src/client/sidebar-rail/state.ts";
import { getLibraryStore, resetLibraryStores } from "../src/client/library-core/store.ts";
import type { RailClient } from "../src/client/sidebar-rail/client.ts";
import type { RailContextDto, RailNoteDto } from "../src/shared/sidebar-rail-contract.ts";

afterEach(() => { cleanup(); clearRememberedViewTabs(); resetLibraryStores(); });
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
  it("注册 sidebar.right.tab.guide.entry / pane.tab / pane.tab.title（同一 key）并清理时全部取消", () => {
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
    expect(names).toEqual(["sidebar.right.tab.guide.entry", "sidebar.right.pane.tab", "sidebar.right.pane.tab.title"]);
    const opts = register.mock.calls.map(call => (call as unknown[])[0] as Record<string, unknown>);
    expect(opts.map(o => o.name)).toEqual(["sidebar.right.tab.guide.entry", "sidebar.right.pane.tab", "sidebar.right.pane.tab.title"]);
    expect(new Set(opts.map(o => o.key))).toEqual(new Set(["superfish-rail"]));
    expect(tabRegister).toHaveBeenCalledWith(expect.objectContaining({ id: "superfish-rail", kind: "superfish-rail" }));
    expect(document.querySelector("style[data-superfish-siderail]")).not.toBeNull();
    cleanupFn();
    expect(unreg).toHaveBeenCalledTimes(3);
    expect(document.querySelector("style[data-superfish-siderail]")).toBeNull();
  });
});

describe("SidebarRailView 分段与角标", () => {
  it("四个分段按钮切换正常，待办按钮旁显示 pendingCount 角标", async () => {
    const { store } = await setup({ listInbox: vi.fn(async () => ({ items: [], pendingCount: 3, notes: [] })) });
    render(<SidebarRailView store={store} />);
    const inboxTab = tab("待办");
    expect(inboxTab.textContent).toContain("3");
    expect(tab("资料").getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByLabelText("资料分段")).toBeTruthy();
    fireEvent.click(tab("待办"));
    expect(screen.getByLabelText("待办分段")).toBeTruthy();
    expect(tab("待办").getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(tab("成果"));
    expect(screen.getByLabelText("成果分段")).toBeTruthy();
    fireEvent.click(tab("便签"));
    expect(screen.getByLabelText("便签分段")).toBeTruthy();
  });
});

describe("便签分段", () => {
  it("编辑正文点保存带正确 baseRevision；发到本会话显示 receipt.message；切允许伙伴参考调更新；已删除点恢复调 restore", async () => {
    const m = mocks();
    m.updateNote.mockResolvedValueOnce(note({ body: "改过的", baseRevision: 2, librarySync: "synced" }))
      .mockResolvedValueOnce(note({ body: "改过的", shareWithBot: true, baseRevision: 3 }));
    m.sendNote.mockResolvedValueOnce({
      note: note({ body: "改过的", baseRevision: 2, lastSentAt: TS, lastSentStatus: "queued" as const }),
      receipt: { state: "queued" as const, message: "已投递到会话队列", targetSessionUid: "s1" },
    });
    const store = createSidebarRailStore(m as unknown as RailClient, { uuid: () => "req-1" });
    await store.setSessionUid("s1");
    render(<SidebarRailView store={store} />);
    fireEvent.click(tab("便签"));
    const card = screen.getByLabelText("便签-n1");
    fireEvent.click(card.querySelector(".sfr-note-summary")!);
    const textarea = within(card).getByLabelText("便签正文-n1") as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "改过的" } });
    expect(store.getState().notes.dirtyIds).toContain("n1");
    expect(within(card).getByText("未保存")).toBeTruthy();
    fireEvent.click(within(card).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(m.updateNote).toHaveBeenCalledWith("n1", { baseRevision: 1, patch: { body: "改过的" } }));
    expect(store.getState().notes.items[0].baseRevision).toBe(2);
    fireEvent.click(within(card).getByRole("button", { name: "发回来源会话" }));
    await waitFor(() => expect(m.sendNote).toHaveBeenCalled());
    expect((await screen.findAllByText(/已投递到会话队列/)).length).toBeGreaterThan(0);
    fireEvent.click(within(card).getByRole("checkbox", { name: "允许本会话伙伴参考" }));
    await waitFor(() => expect(m.updateNote).toHaveBeenLastCalledWith("n1", { baseRevision: 2, patch: { shareWithBot: true } }));
    m.listNotes.mockResolvedValue({ items: [note({ deletedAt: TS })], total: 1 });
    fireEvent.click(screen.getByLabelText("已删除"));
    await waitFor(() => expect(screen.getByLabelText("已删便签-n1")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "恢复" }));
    await waitFor(() => expect(m.restoreNote).toHaveBeenCalledWith("n1", 1));
  });

  it("librarySync failed 显示未完成而不谎称已同步", async () => {
    const m = mocks();
    m.updateNote.mockResolvedValue(note({ body: "超长内容", baseRevision: 2, librarySync: "failed" }));
    const store = createSidebarRailStore(m as unknown as RailClient, { uuid: () => "req-1" });
    await store.setSessionUid("s1");
    render(<SidebarRailView store={store} />);
    fireEvent.click(tab("便签"));
    const card = screen.getByLabelText("便签-n1");
    fireEvent.click(card.querySelector(".sfr-note-summary")!);
    fireEvent.change(within(card).getByLabelText("便签正文-n1"), { target: { value: "超长内容" } });
    fireEvent.click(within(card).getByRole("button", { name: "保存" }));
    expect(await screen.findByText("已保存到便签，但同步到项目资料未完成")).toBeTruthy();
    expect(screen.queryByText("已进项目资料")).toBeNull();
  });
});

describe("资料分段", () => {
  it("凭据项显示授权按钮且不显示密码明文；点授权调接口显示 message；非凭据点加入引用篮进列表", async () => {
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
    fireEvent.click(tab("资料"));
    await screen.findByText("数据库口令");
    const credCard = screen.getByLabelText("资料-c1");
    fireEvent.click(credCard.querySelector(".sfr-material-head")!);
    expect(within(credCard).getByRole("button", { name: "授权本会话使用" })).toBeTruthy();
    expect(screen.queryByText(/密码|secret|口令明文/)).toBeNull();
    fireEvent.click(within(credCard).getByRole("button", { name: "授权本会话使用" }));
    await waitFor(() => expect(lib.authorizeForSession).toHaveBeenCalledWith("c1", "s1"));
    expect(await screen.findByText("已授权本会话使用该凭据。")).toBeTruthy();
    const docCard = screen.getByLabelText("资料-m1");
    fireEvent.click(docCard.querySelector(".sfr-material-head")!);
    await waitFor(() => expect(lib.source).toHaveBeenCalledWith("m1"));
    fireEvent.click(within(docCard).getByRole("button", { name: "加入引用篮" }));
    expect(store.getState().basket.items).toHaveLength(1);
    expect(screen.getByLabelText("引用篮")).toBeTruthy();
  });
});

describe("待办分段", () => {
  it("点「仅本次批准」调用 decideApproval decision:approved scope:once 并刷新角标", async () => {
    const approval = {
      kind: "approval" as const, id: "ap1", approvalId: "ap1", subjectKind: "deliverable", subjectId: "d1",
      title: "批准发布周报", note: "请确认", requestedBy: "小鲸", requestedAt: TS,
    };
    let approved = false;
    const listInbox = vi.fn(async () => approved
      ? { items: [], pendingCount: 0, notes: [] }
      : { items: [approval], pendingCount: 1, notes: [] });
    const { m, store } = await setup({ listInbox });
    m.decideApproval.mockImplementation(async () => { approved = true; return { approvalId: "ap1", decision: "approved" as const, scope: "once" as const }; });
    render(<SidebarRailView store={store} />);
    expect(tab("待办").textContent).toContain("1");
    fireEvent.click(tab("待办"));
    fireEvent.click(screen.getByRole("button", { name: "批准此单" }));
    await waitFor(() => expect(m.decideApproval).toHaveBeenCalledWith("ap1", { decision: "approved" }));
    await waitFor(() => expect(store.getState().context?.pendingCount).toBe(0));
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
  it("RailGuideEntry 在渲染期读 useTabInfo，点击走 tab.actions.openTab(kind,{replaceTab:true}) 且不再调 hook", () => {
    const registered: Array<{ options: Record<string, unknown>; component: unknown }> = [];
    const register = vi.fn((options: Record<string, unknown>, component: unknown) => { registered.push({ options, component }); return vi.fn(); });
    const inject = vi.fn((_name: string, cb: () => () => void) => { const d = cb(); return () => { if (typeof d === "function") d(); }; });
    const ctx = { slots: { inject, register }, effect: vi.fn(), get: vi.fn(() => undefined) };
    const dispose = applySidebarRail(ctx as never, { client: mocks() as unknown as RailClient });
    const entry = registered.find(item => item.options.name === "sidebar.right.tab.guide.entry");
    expect(entry).toBeTruthy();
    const Guide = entry!.component as (props: { useTabInfo?: () => unknown }) => ReactNode;
    const openTab = vi.fn();
    const close = vi.fn();
    const useTabInfo = vi.fn(() => ({ tab: { actions: { openTab, close } } }));
    render(<Guide useTabInfo={useTabInfo} />);
    expect(useTabInfo).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: /SuperFish 项目助手/ }));
    expect(openTab).toHaveBeenCalledWith("superfish-rail", { replaceTab: true });
    expect(close).not.toHaveBeenCalled();
    expect(useTabInfo).toHaveBeenCalledTimes(1);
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
    expect(inject).toHaveBeenCalledTimes(3);
    expect(register).toHaveBeenCalledTimes(3);
    expect(document.querySelector("style[data-superfish-siderail]")).not.toBeNull();
    first();
    expect(unreg).not.toHaveBeenCalled();
    expect(document.querySelector("style[data-superfish-siderail]")).not.toBeNull();
    second();
    expect(unreg).toHaveBeenCalledTimes(3);
    expect(document.querySelector("style[data-superfish-siderail]")).toBeNull();
    expect(() => { first(); second(); }).not.toThrow();
    seen.clear();
    const third = applySidebarRail(ctx as never, { client: mocks() as unknown as RailClient });
    expect(inject).toHaveBeenCalledTimes(6);
    expect(register).toHaveBeenCalledTimes(6);
    expect(document.querySelector("style[data-superfish-siderail]")).not.toBeNull();
    third();
    expect(document.querySelector("style[data-superfish-siderail]")).toBeNull();
    expect(unreg).toHaveBeenCalledTimes(6);
  });
});

describe("发送状态与跨段引用篮（Y2/Y3）", () => {
  it("lastSentStatus failed 显示 发送失败（可重试），queued 显示 已提交排队中", async () => {
    const failed = note({ noteId: "n1", lastSentStatus: "failed", lastSentAt: TS });
    const queued = note({ noteId: "n2", lastSentStatus: "queued", lastSentAt: TS });
    const { store } = await setup({ listNotes: vi.fn(async () => ({ items: [failed, queued], total: 2 })) });
    render(<SidebarRailView store={store} />);
    fireEvent.click(tab("便签"));
    fireEvent.click(screen.getByLabelText("便签-n1").querySelector(".sfr-note-summary")!);
    expect(await screen.findByText(/发送失败（可重试）/)).toBeTruthy();
    fireEvent.click(screen.getByLabelText("便签-n2").querySelector(".sfr-note-summary")!);
    expect(screen.getByText(/已提交排队中/)).toBeTruthy();
  });

  it("便签「加入引用篮」走完整投递：deliverBasket items 的 refId === note.noteId", async () => {
    const n = note({ noteId: "note_test_1", title: "测试便签", body: "便签正文" });
    const { m, store } = await setup({ listNotes: vi.fn(async () => ({ items: [n], total: 1 })) });
    render(<SidebarRailView store={store} />);
    fireEvent.click(tab("便签"));
    fireEvent.click(screen.getByLabelText("便签-note_test_1").querySelector(".sfr-note-summary")!);
    fireEvent.click(within(screen.getByLabelText("便签-note_test_1")).getByRole("button", { name: "加入引用篮" }));
    expect(store.getState().basket.items[0]).toMatchObject({ kind: "note", refId: "note_test_1" });
    fireEvent.click(screen.getByRole("button", { name: "确认投递" }));
    await waitFor(() => expect(m.deliverBasket).toHaveBeenCalledTimes(1));
    const sent = m.deliverBasket.mock.calls[0]?.[0] as { items: Array<{ kind: string; refId?: string }> };
    expect(sent.items).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "note", refId: "note_test_1" })]));
  });

  it("成果「加入引用篮」走完整投递：deliverBasket items 的 refId === outcomeId（out_...）", async () => {
    const version = { deliveryId: "od_test_1", versionLabel: "v1", title: "方案稿", kind: "document", uri: "", summary: "摘要", createdAt: TS, previewKind: "text" };
    const outcome = { outcomeId: "out_test_1", name: "成果甲", status: "review", updatedAt: TS, versions: [version] };
    const { m, store } = await setup({ listOutcomes: vi.fn(async () => ({ items: [outcome], total: 1, filter: "review" })) });
    render(<SidebarRailView store={store} />);
    fireEvent.click(tab("成果"));
    const card = await screen.findByLabelText("成果-out_test_1");
    fireEvent.click(card.querySelector(".sfr-outcome-row")!);
    fireEvent.click(within(card).getByRole("button", { name: "加入引用篮" }));
    expect(store.getState().basket.items[0]).toMatchObject({ kind: "outcome", refId: "out_test_1", deliveryId: "od_test_1" });
    fireEvent.click(screen.getByRole("button", { name: "确认投递" }));
    await waitFor(() => expect(m.deliverBasket).toHaveBeenCalledTimes(1));
    const sent = m.deliverBasket.mock.calls[0]?.[0] as { items: Array<{ kind: string; refId?: string; deliveryId?: string }> };
    expect(sent.items).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "outcome", refId: "out_test_1", deliveryId: "od_test_1" })]));
    expect(sent.items[0]?.refId).not.toBe("od_test_1");
  });
});

describe("样式字号", () => {
  it("新增样式表所有 font-size 均 >=15px，无 11/12/13/14px", () => {
    const sizes = [...sidebarRailCss.matchAll(/font-size\s*:\s*(\d+)px/g)].map(match => Number(match[1]));
    expect(sizes.length).toBeGreaterThan(8);
    expect(Math.min(...sizes)).toBeGreaterThanOrEqual(15);
    const files = ["view.tsx", "tabs-inbox-materials.tsx", "tabs-outcomes.tsx", "notes-pane.tsx", "basket.tsx", "index.tsx", "materials-workbench.tsx"];
    const here = dirname(fileURLToPath(import.meta.url));
    for (const file of files) {
      const text = readFileSync(join(here, "..", "src", "client", "sidebar-rail", file), "utf8");
      for (const match of text.matchAll(/fontSize:\s*(\d+)/g)) expect(Number(match[1])).toBeGreaterThanOrEqual(15);
    }
  });
});
