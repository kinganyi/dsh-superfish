// @vitest-environment jsdom
/**
 * m6x-rail 必交定向回归（tree-e27239807914b8c0/p1-rail@v1，task-9）：
 *  - IN-020 项目资料默认「在用」、类别「全部」、真实计数、重置恢复默认、手选可达、清除筛选看全部、无资料/无在用区分；
 *  - IN-018 提示不占布局：教程成功走独立浮层自动收起、失败可复制/重试；筛选外点/键盘/更多互斥/再次点击收起并保留条件；
 *  - IN-019 右栏三按钮紧凑靠右且命中区不缩水（32px 规则仍在）；
 *  - IN-023 两种搜索共用外层 .sfr-search-field:focus-within 单一整组焦点，内框不重复描边，保留 forced-colors；
 *  - IN-013 library-core mutate 仅在缺省 projectId 时补当前项目，显式值/凭据字段不动；失败如实显示安全错误；
 *  - IN-015 两域：宿主嵌入项（转发文本/旁观 tooltip）随官方令牌，不写死字号；自有弹窗/旁观窗保持 >=15px；
 *  - OutcomeRequestDialog 复用统一 CommissionDialog/CommissionFields 内核（不再引用旧 RequirementForm）；saved(result) 的真实 initialReceipt 驱动回执，部分失败/旧服无回执留回执页可仅走 /ask 重试，旧服无回执不显示成功。
 */
import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SidebarRailView } from "../src/client/sidebar-rail/index.tsx";
import { createSidebarRailStore } from "../src/client/sidebar-rail/store.ts";
import { clearRememberedViewTabs, createInitialRailState } from "../src/client/sidebar-rail/state.ts";
import { sidebarRailCss } from "../src/client/sidebar-rail/styles.ts";
import { describeOutcomeSavedNotice, OutcomesPane } from "../src/client/sidebar-rail/tabs-outcomes.tsx";
import { LibraryRequestError } from "../src/client/library-core/client.ts";
import { describeLibraryFailure, getLibraryStore, resetLibraryStores, type LibraryStore } from "../src/client/library-core/store.ts";
import { setActiveHostDraftWriter } from "../src/client/forward/hostDraftWriter.ts";
import { SelectionForwardSlot } from "../src/client/native-slots/SelectionForwardSlot.tsx";
import { SPECTATE_TOOLTIP_CSS } from "../src/client/spectate/RowAction.tsx";
import { SPECTATE_FONT_SIZE } from "../src/client/spectate/minimal-dark.ts";
import type { RailClient } from "../src/client/sidebar-rail/client.ts";
import type { RailContextDto } from "../src/shared/sidebar-rail-contract.ts";
import type { N1OutcomeItem, N1ProjectDetail, N1PushReceipt, N1SessionBinding } from "../src/shared/stage-n1-contracts.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const TS = "2026-12-31T10:00:00.000Z";

const context: RailContextDto = {
  sessionUid: "s1", hostSessionId: "h1", sessionTitle: "会话一", projectId: "p1", projectName: "项目一",
  botId: "b1", botName: "小鲸", role: "worker", roleLabel: "执行", streamId: "st1", executorLabel: "本机",
  mountedFunctions: [], pendingCount: 0,
};

type TestItem = Record<string, unknown> & { id: string; kind: string; title: string; state: string; version: number };
function libItem(patch: Partial<TestItem> & { id: string; kind: string; title: string; state: string }): TestItem {
  return {
    version: 1, account: "", note: "", links: [], source: "owner", sessionId: null, botId: null,
    updatedAt: TS, environment: "", location: "", ...patch,
  };
}

const ACTIVE_A = libItem({ id: "a1", kind: "document", title: "在用规范", state: "active", location: "D:\\docs\\spec.md", note: "现行资料说明" });
const ACTIVE_B = libItem({ id: "a2", kind: "credential", title: "在用凭据", state: "active", account: "demo_account" });
const PENDING_1 = libItem({ id: "p1", kind: "document", title: "待确认提案甲", state: "pending", location: "D:\\docs\\pending.md", note: "提议说明" });
const PENDING_2 = libItem({ id: "p2", kind: "service", title: "待确认提案乙", state: "pending", location: "https://example.test/proof" });
const PENDING_CRED = libItem({
  id: "pc1", kind: "credential", title: "待更新凭据", state: "pending", account: "rotate_account_demo",
  conflict: { id: "c-old", title: "旧凭据", version: 1, projects: 1 },
});
const ARCHIVED = libItem({ id: "r1", kind: "document", title: "已归档资料", state: "archived", location: "D:\\docs\\old.md" });
const IGNORED = libItem({ id: "i1", kind: "document", title: "已忽略资料", state: "ignored" });
const MIXED = [ACTIVE_A, ACTIVE_B, PENDING_1, PENDING_2, ARCHIVED, IGNORED];

function memoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() { return data.size; },
    clear() { data.clear(); },
    getItem(key) { return data.has(key) ? (data.get(key) as string) : null; },
    key(index) { return Array.from(data.keys())[index] ?? null; },
    removeItem(key) { data.delete(key); },
    setItem(key, value) { data.set(String(key), String(value)); },
  };
}

function railMocks(over: Record<string, unknown> = {}) {
  return {
    getContext: vi.fn(async () => context), getContextReceipt: vi.fn(async () => ({})),
    listFunctions: vi.fn(async () => ({ items: [] })), mountFunction: vi.fn(), unmountFunction: vi.fn(),
    listOutcomes: vi.fn(async (_uid: string, filter: string) => ({ items: [], total: 0, filter })),
    listNotes: vi.fn(async () => ({ items: [], total: 0 })),
    createNote: vi.fn(), updateNote: vi.fn(), deleteNote: vi.fn(), restoreNote: vi.fn(), sendNote: vi.fn(),
    syncNotes: vi.fn(), searchMaterials: vi.fn(), getMaterialDetail: vi.fn(), authorizeMaterial: vi.fn(),
    deliverBasket: vi.fn(), listInbox: vi.fn(async () => ({ items: [], pendingCount: 0, notes: [] })),
    answerQuestion: vi.fn(), decideApproval: vi.fn(), getArtifactSnapshot: vi.fn(), captureArtifactSnapshot: vi.fn(),
    reviewAnnotation: vi.fn(), listProjectSessions: vi.fn(async () => []),
    ...over,
  };
}

async function mountRail(items: TestItem[], over: Record<string, unknown> = {}, railOver: Record<string, unknown> = {}) {
  const m = railMocks(railOver);
  const lib = {
    snapshot: vi.fn(async () => ({ items, projects: [], members: [], supported: true, sources: [] })),
    mutate: vi.fn(async () => ({ saved: true as const, id: "x" })),
    source: vi.fn(async () => ({ title: "项目规范", text: "规范正文预览", truncated: false })),
    authorizeForSession: vi.fn(async () => ({ ok: true, message: "已授权本会话使用该凭据。", credentialExposed: false as const })),
    ...over,
  };
  resetLibraryStores();
  getLibraryStore("p1", { client: lib as never });
  const store = createSidebarRailStore(m as unknown as RailClient, { uuid: () => "req-rail" });
  await store.setSessionUid("s1");
  const view = render(<SidebarRailView store={store} />);
  return { m, lib, store, ...view };
}

function ruleBody(css: string, pattern: RegExp): string {
  const match = css.match(pattern);
  return match ? match[1] ?? "" : "";
}

function openGuide() {
  fireEvent.click(screen.getByLabelText("更多资料操作"));
  fireEvent.click(screen.getByRole("button", { name: "提示词", hidden: true }));
}

beforeEach(() => {
  const storage = memoryStorage();
  Object.defineProperty(window, "localStorage", { value: storage, configurable: true });
  try { Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true }); } catch { /* same ref */ }
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  clearRememberedViewTabs();
  resetLibraryStores();
  setActiveHostDraftWriter(null);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("IN-020 资料状态默认在用、类别全部、真实计数与可达性", () => {
  it("默认在用只列在用；真实计数胶囊按快照计算；手选待确认/全部可达；开合保留条件；显示按钮收起并回焦", async () => {
    await mountRail(MIXED);
    await screen.findByText("在用规范", { selector: "strong" });
    expect(screen.getByText("在用凭据", { selector: "strong" })).toBeTruthy();
    for (const hidden of ["待确认提案甲", "待确认提案乙", "已归档资料", "已忽略资料"]) {
      expect(screen.queryByText(hidden, { selector: "strong" })).toBeNull();
    }
    // 真实计数来自该快照：全部 6 / 待确认 2 / 在用 2 / 已归档 1 / 已忽略 1（不写死条数）。
    expect(screen.getByLabelText("筛选项目资料").textContent).toBe("筛选 · 1 · 2 条");
    expect(screen.getByText("有 2 条待确认资料，请先收录或忽略")).toBeTruthy();

    const summary = screen.getByLabelText("筛选项目资料");
    const details = summary.closest("details") as HTMLDetailsElement;
    fireEvent.click(summary);
    expect(screen.getByRole("button", { name: /全部 6/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /待确认 2/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /在用 2/ }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: /已归档 1/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /已忽略 1/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: "全部" }).getAttribute("aria-pressed")).toBe("true");

    fireEvent.click(screen.getByRole("button", { name: /待确认 2/ }));
    await waitFor(() => expect(screen.getByText("待确认提案甲", { selector: "strong" })).toBeTruthy());
    expect(screen.getByText("待确认提案乙", { selector: "strong" })).toBeTruthy();
    expect(screen.queryByText("在用规范", { selector: "strong" })).toBeNull();
    // 收起再打开：手选状态保留，不回退默认。
    fireEvent.click(summary);
    expect(details.open).toBe(false);
    fireEvent.click(summary);
    expect(details.open).toBe(true);
    expect(screen.getByRole("button", { name: /待确认 2/ }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByText("待确认提案甲", { selector: "strong" })).toBeTruthy();

    // 手选「全部」可达：6 条全部显示，摘要无生效筛选前缀。
    fireEvent.click(screen.getByRole("button", { name: /全部 6/ }));
    await waitFor(() => expect(screen.getByLabelText("筛选项目资料").textContent).toBe("筛选 · 6 条"));
    for (const title of ["在用规范", "在用凭据", "待确认提案甲", "待确认提案乙", "已归档资料", "已忽略资料"]) {
      expect(screen.getByText(title, { selector: "strong" })).toBeTruthy();
    }
    // 类别筛选与重置：重置恢复默认「在用 + 类别全部」。
    fireEvent.click(screen.getByRole("button", { name: "服务与网站" }));
    await waitFor(() => expect(screen.getByLabelText("筛选项目资料").textContent).toBe("筛选 · 1 · 1 条"));
    expect(screen.getByText("待确认提案乙", { selector: "strong" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "重置" }));
    await waitFor(() => expect(screen.getByLabelText("筛选项目资料").textContent).toBe("筛选 · 1 · 2 条"));
    expect(screen.getByRole("button", { name: /在用 2/ }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: "全部" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByText("在用规范", { selector: "strong" })).toBeTruthy();
    expect(screen.queryByText("待确认提案甲", { selector: "strong" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /显示 2 条/ }));
    expect(details.open).toBe(false);
    expect(document.activeElement).toBe(summary);
  });

  it("无资料与无在用区分：无资料给新建；只有待确认时默认提示无在用，清除筛选可查看全部", async () => {
    await mountRail([]);
    expect(await screen.findByText("这个项目还没有资料。")).toBeTruthy();
    expect(screen.getByRole("button", { name: "新建资料" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "清除筛选" })).toBeNull();
    expect(screen.queryByText(/当前没有在用的资料/)).toBeNull();

    cleanup();
    resetLibraryStores();
    await mountRail([PENDING_1, PENDING_2, ARCHIVED]);
    expect(await screen.findByText("当前没有在用的资料，清除筛选可查看全部。")).toBeTruthy();
    expect(screen.queryByText("待确认提案甲", { selector: "strong" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "清除筛选" }));
    await waitFor(() => expect(screen.getByText("待确认提案甲", { selector: "strong" })).toBeTruthy());
    expect(screen.getByText("待确认提案乙", { selector: "strong" })).toBeTruthy();
    expect(screen.getByText("已归档资料", { selector: "strong" })).toBeTruthy();
    expect(screen.getByLabelText("筛选项目资料").textContent).toBe("筛选 · 3 条");
    fireEvent.click(screen.getByLabelText("筛选项目资料"));
    expect(screen.getByRole("button", { name: /全部 3/ }).getAttribute("aria-pressed")).toBe("true");
  });

  it("搜索无匹配时给清除筛选，清除后连搜索词一起清空并可查看全部", async () => {
    await mountRail(MIXED);
    await screen.findByText("在用规范", { selector: "strong" });
    fireEvent.change(screen.getByLabelText("搜索资料"), { target: { value: "不存在的关键字zz" } });
    expect(await screen.findByText("没有符合当前筛选的资料，试试清除筛选。")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "清除筛选" }));
    await waitFor(() => expect(screen.getByLabelText("搜索资料")).toHaveProperty("value", ""));
    expect(screen.getByLabelText("筛选项目资料").textContent).toBe("筛选 · 6 条");
    expect(screen.getByText("待确认提案甲", { selector: "strong" })).toBeTruthy();
    expect(screen.getByText("已归档资料", { selector: "strong" })).toBeTruthy();
  });
});

describe("IN-018/IN-019 筛选开合、外点键盘、更多互斥与紧凑工具条", () => {
  it("再次点击筛选收起；外点/键盘关闭并回焦；与更多菜单互斥；点浮层内部与选条件不误关", async () => {
    await mountRail([ACTIVE_A, PENDING_1]);
    await screen.findByText("在用规范", { selector: "strong" });
    const summary = screen.getByLabelText("筛选项目资料");
    const details = summary.closest("details") as HTMLDetailsElement;
    const moreSummary = screen.getByLabelText("更多资料操作");
    const more = moreSummary.closest("details") as HTMLDetailsElement;

    fireEvent.click(summary);
    expect(details.open).toBe(true);
    fireEvent.click(summary);
    expect(details.open).toBe(false);
    fireEvent.click(summary);
    fireEvent.click(screen.getByRole("button", { name: /待确认 1/ }));
    fireEvent.pointerDown(screen.getByRole("button", { name: /待确认 1/ }));
    expect(details.open).toBe(true);

    // 外点（不聚焦元素）也能关闭，手选条件保留。
    fireEvent.pointerDown(document.body);
    expect(details.open).toBe(false);
    expect(screen.getByText("待确认提案甲", { selector: "strong" })).toBeTruthy();
    fireEvent.click(summary);
    expect(details.open).toBe(true);
    expect(screen.getByRole("button", { name: /待确认 1/ }).getAttribute("aria-pressed")).toBe("true");

    // 打开「更多」自动收起筛选；反向亦然。
    fireEvent.click(moreSummary);
    expect(more.open).toBe(true);
    expect(details.open).toBe(false);
    fireEvent.click(summary);
    expect(details.open).toBe(true);
    expect(more.open).toBe(false);

    // Escape 关闭并把焦点还给摘要。
    fireEvent.keyDown(summary, { key: "Escape" });
    expect(details.open).toBe(false);
    expect(document.activeElement).toBe(summary);
    fireEvent.click(moreSummary);
    expect(more.open).toBe(true);
    fireEvent.keyDown(moreSummary, { key: "Escape" });
    expect(more.open).toBe(false);
    expect(document.activeElement).toBe(moreSummary);
  });

  it("三按钮紧凑靠右且命中区不缩水：规则保留 32px 命中区、眼睛 margin-left:auto、工具行 flex-start + 4px 间距", async () => {
    const { container } = await mountRail([ACTIVE_A]);
    await screen.findByText("在用规范", { selector: "strong" });
    const toolbar = container.querySelector(".sfr-materials-toolbar") as HTMLElement;
    const kids = Array.from(toolbar.children);
    expect(kids[0]?.className).toContain("sfr-sieve");
    expect(kids[1]?.getAttribute("data-testid")).toBe("materials-eye-toggle");
    expect(kids[2]?.className).toContain("sfr-manage");
    expect(kids[3]?.className).toContain("sfr-more-menu");

    const css = sidebarRailCss;
    const toolbarBodies = Array.from(css.matchAll(/\.sfr-desk \.sfr-materials-toolbar\s*\{([^}]*)\}/g)).map(m => m[1] ?? "");
    const toolbarRule = toolbarBodies.find(body => body.includes("justify-content")) ?? "";
    expect(toolbarRule).toContain("justify-content:flex-start");
    expect(toolbarRule).toContain("gap:4px");
    const eyeRule = ruleBody(css, /\.sfr-desk \.sfr-materials-workbench \.sfr-materials-toolbar button\.sfr-eye-toggle\s*\{([^}]*)\}/);
    expect(eyeRule).toContain("margin-left:auto");
    expect(eyeRule).toContain("width:32px");
    expect(eyeRule).toContain("min-width:32px");
    expect(eyeRule).toContain("height:32px");
    expect(eyeRule).toContain("min-height:32px");
    const manageRule = ruleBody(css, /\.sfr-desk \.sfr-materials-workbench \.sfr-materials-toolbar button\.sfr-manage\s*\{([^}]*)\}/);
    expect(manageRule).toContain("height:32px");
    expect(manageRule).toContain("min-height:32px");
    // 同名规则 railPrint 旧段在前、现代皮肤层在后，按同样特异性后者生效；取生效的 32px 那条。
    const moreRule = Array.from(css.matchAll(/\.sfr-desk \.sfr-materials-toolbar \.sfr-more-menu > summary\s*\{([^}]*)\}/g))
      .map(m => m[1] ?? "").find(body => body.includes("width:32px")) ?? "";
    expect(moreRule).toContain("width:32px");
    expect(moreRule).toContain("min-width:32px");
    expect(moreRule).toContain("height:32px");
    expect(moreRule).toContain("min-height:32px");
    // 不再用 space-between 把三个按钮拉散。
    expect(toolbarRule).not.toContain("space-between");
  });
});

describe("IN-018 教程结果：独立浮层、成功自动收起、失败可复制与重试", () => {
  it("成功：走 Feedback 独立浮层（不在资料列表流内），4.2s 后自动收起", async () => {
    const writer = vi.fn(async () => ({ ok: true as const, via: "host" as const, message: "已写入" }));
    setActiveHostDraftWriter(writer);
    await mountRail([ACTIVE_A]);
    await screen.findByText("在用规范", { selector: "strong" });

    vi.useFakeTimers();
    openGuide();
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    const card = document.querySelector(".sf-feedback");
    expect(card).toBeTruthy();
    expect(card!.getAttribute("data-tone")).toBe("ok");
    expect(card!.textContent).toContain("已把使用教程追加到当前会话输入框，可继续补充要求后发送。");
    expect(card!.querySelector('[role="status"]')).toBeTruthy();
    // 独立层：portal 到 .sf-feedback-stack，不是 .sfr-materials-workbench 的子节点，也不再使用旧的内联块。
    expect(card!.closest(".sf-feedback-stack")).toBeTruthy();
    expect(card!.closest(".sfr-materials-workbench")).toBeNull();
    expect(document.querySelector(".sfr-guide-feedback")).toBeNull();
    expect(screen.queryByRole("button", { name: "复制提示词" })).toBeNull();
    expect(writer).toHaveBeenCalledTimes(1);

    await act(async () => { vi.advanceTimersByTime(4300); });
    expect(document.querySelector(".sf-feedback")).toBeNull();
  });

  it("失败：保留真实错误与复制/重试；复制失败如实提示，复制成功转为成功提示；重试写入真实再试", async () => {
    const writer = vi.fn()
      .mockResolvedValueOnce({ ok: false as const, message: "目标会话暂不可写" })
      .mockResolvedValueOnce({ ok: true as const, message: "已写入" });
    setActiveHostDraftWriter(writer);
    await mountRail([ACTIVE_A]);
    await screen.findByText("在用规范", { selector: "strong" });
    openGuide();
    expect(await screen.findByText(/目标会话暂不可写/)).toBeTruthy();
    let card = document.querySelector(".sf-feedback") as HTMLElement;
    expect(card.getAttribute("data-tone")).toBe("danger");
    expect(card.closest(".sfr-materials-workbench")).toBeNull();
    expect(within(card).getByRole("alert").textContent).toContain("目标会话暂不可写");
    const copyBtn = screen.getByTestId("materials-guide-copy");
    expect(copyBtn.textContent).toBe("复制提示词");
    expect(screen.getByTestId("materials-guide-retry").textContent).toBe("重试写入");

    // 复制失败：保留失败态与复制/重试入口，不假报已复制。
    Object.defineProperty(navigator, "clipboard", { value: { writeText: vi.fn(async () => { throw new Error("denied"); }) }, configurable: true });
    fireEvent.click(copyBtn);
    expect(await screen.findByText("复制未成功，请手动选择文本复制。")).toBeTruthy();
    card = document.querySelector(".sf-feedback") as HTMLElement;
    expect(card.getAttribute("data-tone")).toBe("danger");
    expect(screen.getByTestId("materials-guide-copy")).toBeTruthy();
    expect(screen.getByTestId("materials-guide-retry")).toBeTruthy();

    // 复制成功：转为成功提示。
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    fireEvent.click(screen.getByTestId("materials-guide-copy"));
    expect(await screen.findByText("已复制提示词，可粘贴到当前会话输入框。")).toBeTruthy();
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(document.querySelector(".sf-feedback")?.getAttribute("data-tone")).toBe("ok");

    // 重试：不刷新页面，直接重新调用宿主草稿写入器并成功。
    cleanup();
    resetLibraryStores();
    const writer2 = vi.fn()
      .mockResolvedValueOnce({ ok: false as const, message: "目标会话暂不可写" })
      .mockResolvedValueOnce({ ok: true as const, message: "已写入" });
    setActiveHostDraftWriter(writer2);
    await mountRail([ACTIVE_A]);
    await screen.findByText("在用规范", { selector: "strong" });
    openGuide();
    expect(await screen.findByText(/目标会话暂不可写/)).toBeTruthy();
    fireEvent.click(screen.getByTestId("materials-guide-retry"));
    expect(await screen.findByText(/已把使用教程追加到当前会话输入框/)).toBeTruthy();
    expect(writer2).toHaveBeenCalledTimes(2);
    expect(document.querySelector(".sf-feedback")?.getAttribute("data-tone")).toBe("ok");
  });

  it("提示词菜单不渲染说明段（无 sfr-guide-menu-hint 与「可改后再发」），提示词按钮保留 title/aria-label 且真实教程追加仍可用", async () => {
    const writer = vi.fn(async () => ({ ok: true as const, via: "host" as const, message: "已写入" }));
    setActiveHostDraftWriter(writer);
    const { container } = await mountRail([ACTIVE_A]);
    await screen.findByText("在用规范", { selector: "strong" });

    fireEvent.click(screen.getByLabelText("更多资料操作"));
    expect(container.querySelector(".sfr-guide-menu-hint")).toBeNull();
    expect(document.querySelector(".sfr-guide-menu-hint")).toBeNull();
    expect(screen.queryByText(/可改后再发/)).toBeNull();
    expect(document.body.textContent ?? "").not.toContain("可改后再发");

    const guideBtn = screen.getByRole("button", { name: "提示词" }) as HTMLButtonElement;
    expect(guideBtn.getAttribute("aria-label")).toBe("提示词");
    expect(guideBtn.getAttribute("title")).toBe("把项目资料使用教程放入当前会话输入框（追加不覆盖）");
    expect(guideBtn.disabled).toBe(false);

    fireEvent.click(guideBtn);
    await waitFor(() => expect(writer).toHaveBeenCalledTimes(1));
    expect(writer.mock.calls[0]?.[0]).toBe("h1");
    expect(String(writer.mock.calls[0]?.[1] ?? "").length).toBeGreaterThan(0);
    expect(await screen.findByText(/已把使用教程追加到当前会话输入框/)).toBeTruthy();
  });
});

describe("IN-023 两种搜索共用单一整组焦点", () => {
  it("CSS：外层 focus-within 唯一描边/阴影；资料与便签内框点击与键盘都清零；保留全局规则与 forced-colors", () => {
    const css = sidebarRailCss;
    const ring = ruleBody(css, /\.sfr-search-field:focus-within\s*\{([^}]*)\}/);
    expect(ring).toContain("border-color:var(--sf-btn-primary-bg)");
    expect(ring).toContain("box-shadow:0 0 0 3px var(--sf-accent-soft)");
    expect(ring).toContain("background:var(--sf-surface)");

    // 两种搜索的输入共同命中清零规则（资料 .sfr-find + 便签 .sfr-note-search）。
    const baseRule = css.match(/\.sfr-desk \.sfr-find \.sfr-search-field input,[\s\S]*?\{[^}]*\}/)?.[0] ?? "";
    expect(baseRule).toContain(".sfr-desk .sfr-note-search .sfr-search-field input");
    expect(baseRule).toContain("border:0");
    expect(baseRule).toContain("box-shadow:none");
    expect(baseRule).toContain("outline:none");
    const focusRule = css.match(/\.sfr-desk \.sfr-find \.sfr-search-field input:focus,[\s\S]*?\{[^}]*\}/)?.[0] ?? "";
    expect(focusRule).toContain(".sfr-desk .sfr-note-search .sfr-search-field input:focus");
    expect(focusRule).toContain(".sfr-desk .sfr-search-field input[type=\"search\"]:focus");
    expect(focusRule).toContain(".sfr-desk .sfr-search-field input[type=\"search\"]:focus-visible");
    expect(focusRule).toContain("border:0");
    expect(focusRule).toContain("box-shadow:none");
    // 只限搜索内框，不全局移除输入焦点样式：通用输入 :focus 规则仍在。
    expect(css).toContain(".sfr-desk input:not([type=\"checkbox\"]):focus, .sfr-desk textarea:focus, .sfr-desk select:focus");
    expect(css).toContain("box-shadow:0 0 0 3px var(--sf-accent-soft); outline:none;");
    // 高对比：外圈仍可见。
    expect(css).toContain("@media (forced-colors: active)");
    expect(css).toContain("outline:2px solid Highlight");
  });

  it("DOM：资料搜索与便签搜索都位于 .sfr-search-field 内并可聚焦；便签不再只靠 .sfr-find 豁免", async () => {
    await mountRail([ACTIVE_A]);
    await screen.findByText("在用规范", { selector: "strong" });
    const materialInput = screen.getByLabelText("搜索资料") as HTMLInputElement;
    expect(materialInput.closest(".sfr-search-field")).toBeTruthy();
    expect(materialInput.closest(".sfr-find")).toBeTruthy();
    materialInput.focus();
    expect(document.activeElement).toBe(materialInput);

    fireEvent.click(screen.getByRole("button", { name: /提示词便签/ }));
    const noteInput = await screen.findByLabelText("搜索提示词") as HTMLInputElement;
    const field = noteInput.closest(".sfr-search-field");
    expect(field).toBeTruthy();
    expect(field!.className).toContain("sfr-note-search-field");
    expect(noteInput.closest(".sfr-find")).toBeNull();
    noteInput.focus();
    expect(document.activeElement).toBe(noteInput);
    // 外层整组焦点来自 :focus-within；内框不带自己的边框/圆角样式（静态契约由上一用例锁定）。
    expect(noteInput.getAttribute("type")).toBe("search");
  });
});

describe("IN-013 资料操作 projectId 与失败安全", () => {
  it("store.mutate 仅缺省时补当前 projectId；显式值/空串保留；凭据 rotate 字段不动；调用方对象不改写", async () => {
    resetLibraryStores();
    const posted: Array<Record<string, unknown>> = [];
    const client = {
      snapshot: vi.fn(async () => ({ items: [], projects: [], members: [], supported: true, sources: [] })),
      mutate: vi.fn(async (body: Record<string, unknown>) => { posted.push(body); return { saved: true as const, id: "x" }; }),
      source: vi.fn(async () => ({ title: "", text: "", truncated: false })),
      authorizeForSession: vi.fn(async () => ({ ok: true, message: "", credentialExposed: false as const })),
    };
    const s = getLibraryStore("p1", { client: client as never });

    const accept = { action: "accept" as const, id: "p1", version: 1 };
    await s.mutate(accept);
    expect(posted[0]).toEqual({ action: "accept", id: "p1", version: 1, projectId: "p1" });
    expect("projectId" in accept).toBe(false);

    const explicit = { action: "link" as const, id: "m1", version: 2, projectId: "p-other" };
    await s.mutate(explicit);
    expect(posted[1]).toEqual({ action: "link", id: "m1", version: 2, projectId: "p-other" });
    expect(explicit.projectId).toBe("p-other");

    const empty = { action: "ignore" as const, id: "m2", version: 3, projectId: "" };
    await s.mutate(empty);
    expect(posted[2]).toEqual({ action: "ignore", id: "m2", version: 3, projectId: "" });

    const rotateExplicit = { action: "rotate" as const, id: "cred-new", version: 1, projectId: "p1", targetId: "cred-old", targetVersion: 3 };
    await s.mutate(rotateExplicit);
    expect(posted[3]).toEqual(rotateExplicit);

    const rotateMissing = { action: "rotate" as const, id: "cred-new-2", version: 1, targetId: "cred-old", targetVersion: 4 };
    await s.mutate(rotateMissing);
    expect(posted[4]).toEqual({ action: "rotate", id: "cred-new-2", version: 1, targetId: "cred-old", targetVersion: 4, projectId: "p1" });
  });

  it("忙时重复提交只发一次；失败如实写入 error/message=null 且不刷新快照", async () => {
    resetLibraryStores();
    let rejectFirst!: (reason: Error) => void;
    const mutate = vi.fn(() => new Promise<{ saved: true; id: string }>((_resolve, reject) => { rejectFirst = reject; }));
    const snapshot = vi.fn(async () => ({ items: [], projects: [], members: [], supported: true, sources: [] }));
    const s: LibraryStore = getLibraryStore("p1", {
      client: {
        snapshot, mutate,
        source: vi.fn(async () => ({ title: "", text: "", truncated: false })),
        authorizeForSession: vi.fn(async () => ({ ok: true, message: "", credentialExposed: false as const })),
      } as never,
    });
    const first = s.mutate({ action: "accept", id: "p1", version: 1 });
    const second = s.mutate({ action: "accept", id: "p1", version: 1 });
    await expect(second).resolves.toBe(false);
    expect(mutate).toHaveBeenCalledTimes(1);
    expect(mutate).toHaveBeenCalledWith({ action: "accept", id: "p1", version: 1, projectId: "p1" });
    expect(s.getState().busy).toBe(true);
    rejectFirst(new Error("资料不存在或当前无权操作"));
    await expect(first).resolves.toBe(false);
    expect(s.getState().error).toBe("资料不存在或当前无权操作");
    expect(s.getState().message).toBeNull();
    expect(s.getState().busy).toBe(false);
    expect(snapshot).not.toHaveBeenCalled();
  });

  it("UI 收录/更新凭据：缺省补当前 projectId；失败显示安全错误与重试，不假装成功", async () => {
    const failMutate = vi.fn(async () => { throw new Error("资料不存在或当前无权操作"); });
    await mountRail([ACTIVE_A, PENDING_1, PENDING_CRED], { mutate: failMutate });
    await screen.findByText("在用规范", { selector: "strong" });
    fireEvent.click(screen.getByLabelText("筛选项目资料"));
    fireEvent.click(screen.getByRole("button", { name: /待确认 2/ }));
    const p1 = await screen.findByLabelText("资料-p1");
    fireEvent.click(within(p1).getByRole("button", { name: "收录" }));
    await waitFor(() => expect(failMutate).toHaveBeenCalledWith({ action: "accept", id: "p1", version: 1, projectId: "p1" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("资料不存在或当前无权操作");
    expect(screen.getByRole("button", { name: "重试" })).toBeTruthy();

    cleanup();
    resetLibraryStores();
    const okMutate = vi.fn(async () => ({ saved: true as const, id: "x" }));
    await mountRail([ACTIVE_A, PENDING_1, PENDING_CRED], { mutate: okMutate });
    await screen.findByText("在用规范", { selector: "strong" });
    fireEvent.click(screen.getByLabelText("筛选项目资料"));
    fireEvent.click(screen.getByRole("button", { name: /待确认 2/ }));
    const rotateCard = await screen.findByLabelText("资料-pc1");
    fireEvent.click(within(rotateCard).getByRole("button", { name: "更新原凭据" }));
    fireEvent.click(within(rotateCard).getByRole("button", { name: "确认更新原凭据" }));
    await waitFor(() => expect(okMutate).toHaveBeenCalledWith({ action: "rotate", id: "pc1", version: 1, targetId: "c-old", targetVersion: 1, projectId: "p1" }));
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("IN-013 补充：busy 覆盖写入+刷新、状态码映射、切项目与过期请求", () => {
  const snapOf = (items: TestItem[]) => ({ items, projects: [], members: [], supported: true, sources: [] });
  function clientOf(over: Record<string, unknown> = {}) {
    return {
      snapshot: vi.fn(async () => snapOf([])),
      mutate: vi.fn(async () => ({ saved: true as const, id: "x" })),
      source: vi.fn(async () => ({ title: "", text: "", truncated: false })),
      authorizeForSession: vi.fn(async () => ({ ok: true, message: "已授权本会话使用该凭据。", credentialExposed: false as const })),
      ...over,
    };
  }

  it("busy 覆盖写入+刷新：快速二次点收录/忽略只发一次 POST；刷新期间仍拒绝重复；刷新完成才释放并更新快照", async () => {
    resetLibraryStores();
    let resolveMutate: ((value: { saved: true; id: string }) => void) | null = null;
    let resolveRefresh: ((value: unknown) => void) | null = null;
    const snapshot = vi.fn()
      .mockResolvedValueOnce(snapOf([ACTIVE_A, PENDING_1]))
      .mockImplementationOnce(() => new Promise(resolve => { resolveRefresh = resolve; }));
    const mutate = vi.fn(() => new Promise<{ saved: true; id: string }>(resolve => { resolveMutate = resolve; }));
    const s = getLibraryStore("p1", { client: clientOf({ snapshot, mutate }) as never });
    await s.refresh();
    const first = s.mutate({ action: "accept", id: "p1", version: 1 });
    expect(s.getState().busy).toBe(true);
    // 快速二次点（忽略/再次收录）在 busy 期间一律被拒，不发第二个请求。
    expect(await s.mutate({ action: "ignore", id: "p1", version: 1 })).toBe(false);
    expect(await s.mutate({ action: "accept", id: "p1", version: 1 })).toBe(false);
    expect(mutate).toHaveBeenCalledTimes(1);
    expect(mutate).toHaveBeenCalledWith({ action: "accept", id: "p1", version: 1, projectId: "p1" });
    resolveMutate!({ saved: true, id: "p1" });
    await waitFor(() => expect(snapshot).toHaveBeenCalledTimes(2));
    // 写入已返回、刷新尚未返回：busy 仍必须为 true，否则会重复 POST。
    expect(s.getState().busy).toBe(true);
    expect(await s.mutate({ action: "accept", id: "p1", version: 1 })).toBe(false);
    expect(mutate).toHaveBeenCalledTimes(1);
    resolveRefresh!(snapOf([ACTIVE_A, { ...PENDING_1, state: "active", version: 2 }]));
    await expect(first).resolves.toBe(true);
    expect(s.getState().busy).toBe(false);
    expect(s.getState().message).toBe("已收录");
    expect(s.getState().error).toBeNull();
    expect(s.getState().snapshot?.items.find(item => item.id === "p1")?.state).toBe("active");
    expect(s.getState().revision).toBe(2);
  });

  it("UI 快速二次点收录：busy 期间按钮禁用且只发一次；刷新完成显示已收录并移除待确认项", async () => {
    let resolveMutate: ((value: { saved: true; id: string }) => void) | null = null;
    const mutate = vi.fn(() => new Promise<{ saved: true; id: string }>(resolve => { resolveMutate = resolve; }));
    const snapshot = vi.fn()
      .mockResolvedValueOnce(snapOf([ACTIVE_A, PENDING_1]))
      .mockResolvedValueOnce(snapOf([ACTIVE_A, { ...PENDING_1, state: "active", version: 2 }]));
    await mountRail([ACTIVE_A, PENDING_1], { mutate, snapshot });
    await screen.findByText("在用规范", { selector: "strong" });
    fireEvent.click(screen.getByLabelText("筛选项目资料"));
    fireEvent.click(screen.getByRole("button", { name: /待确认 1/ }));
    const card = await screen.findByLabelText("资料-p1");
    const accept = within(card).getByRole("button", { name: "收录" });
    fireEvent.click(accept);
    fireEvent.click(accept);
    expect(mutate).toHaveBeenCalledTimes(1);
    expect(mutate).toHaveBeenCalledWith({ action: "accept", id: "p1", version: 1, projectId: "p1" });
    expect((within(card).getByRole("button", { name: "收录" }) as HTMLButtonElement).disabled).toBe(true);
    resolveMutate!({ saved: true, id: "p1" });
    await waitFor(() => expect(screen.queryByLabelText("资料-p1")).toBeNull());
    expect(await screen.findByText("已收录")).toBeTruthy();
    expect(mutate).toHaveBeenCalledTimes(1);
  });

  it("请求成功但刷新失败：旧快照保留不丢数据；同时给出写入回执与可重试安全错误；重试恢复", async () => {
    resetLibraryStores();
    const oldSnap = snapOf([ACTIVE_A, PENDING_1]);
    const newSnap = snapOf([ACTIVE_A, { ...PENDING_1, state: "active", version: 2 }]);
    const snapshot = vi.fn()
      .mockResolvedValueOnce(oldSnap)
      .mockRejectedValueOnce(new LibraryRequestError("资料服务暂时不可用，请稍后重试", 503, "LIBRARY_UNAVAILABLE"))
      .mockResolvedValueOnce(newSnap);
    const mutate = vi.fn(async () => ({ saved: true as const, id: "p1" }));
    const s = getLibraryStore("p1", { client: clientOf({ snapshot, mutate }) as never });
    await s.refresh();
    expect(await s.mutate({ action: "accept", id: "p1", version: 1 })).toBe(true);
    expect(s.getState().busy).toBe(false);
    // 写入真实成功：回执保留；刷新失败：错误 + 状态码明确，旧快照原样保留。
    expect(s.getState().message).toBe("已收录");
    expect(s.getState().error).toBe("资料服务暂时不可用，请稍后重试");
    expect(s.getState().errorStatus).toBe(503);
    expect(s.getState().errorCode).toBe("LIBRARY_UNAVAILABLE");
    expect(s.getState().errorKind).toBe("unavailable");
    expect(s.getState().snapshot?.items).toHaveLength(2);
    expect(s.getState().snapshot?.items.find(item => item.id === "p1")?.state).toBe("pending");
    // 点「重试」（refresh）成功后清错并拿到最新快照。
    await s.refresh();
    expect(s.getState().error).toBeNull();
    expect(s.getState().errorStatus).toBeNull();
    expect(s.getState().errorCode).toBeNull();
    expect(s.getState().errorKind).toBeNull();
    expect(s.getState().snapshot?.items.find(item => item.id === "p1")?.state).toBe("active");
    expect(mutate).toHaveBeenCalledTimes(1);
  });

  it("消费状态码：分类映射、脱敏不回显凭据；409 自动对账重拉后释放 busy，可用新版本重试", async () => {
    const mapping: Array<[LibraryRequestError, string, number, string]> = [
      [new LibraryRequestError("缺少当前项目，请刷新项目资料后重试。", 400, "LIBRARY_PROJECT_REQUIRED"), "project", 400, "LIBRARY_PROJECT_REQUIRED"],
      [new LibraryRequestError("这份资料不在当前项目，当前项目无权处理它。", 403, "LIBRARY_PROJECT_FORBIDDEN"), "forbidden", 403, "LIBRARY_PROJECT_FORBIDDEN"],
      [new LibraryRequestError("这份资料已不存在或已被删除，请刷新资料列表。", 404, "LIBRARY_NOT_FOUND"), "not_found", 404, "LIBRARY_NOT_FOUND"],
      [new LibraryRequestError("资料已更新，请刷新后重试。", 409, "LIBRARY_STALE"), "stale", 409, "LIBRARY_STALE"],
      [new LibraryRequestError("该资料已收录，不能直接忽略。", 409, "LIBRARY_STATE_CONFLICT"), "conflict", 409, "LIBRARY_STATE_CONFLICT"],
      [new LibraryRequestError("服务繁忙，请稍后再试", 503, "LIBRARY_UNAVAILABLE"), "unavailable", 503, "LIBRARY_UNAVAILABLE"],
    ];
    for (const [error, kind, status, code] of mapping) {
      const described = describeLibraryFailure(error);
      expect(described.kind).toBe(kind);
      expect(described.status).toBe(status);
      expect(described.code).toBe(code);
      expect(described.message).toMatch(/[\u4e00-\u9fff]/);
      expect(described.message).toBe(error.message);
    }
    // 非中文/空业务文案按状态码给出安全回退（前端真正消费 status/code，而不是只透传 message）。
    expect(describeLibraryFailure(new LibraryRequestError("Forbidden", 403, "LIBRARY_PROJECT_FORBIDDEN")).message)
      .toBe("当前项目无权处理这份资料，请刷新后重试。");
    expect(describeLibraryFailure(new LibraryRequestError("Gone", 404, "LIBRARY_NOT_FOUND")).message)
      .toBe("这份资料已不存在或已被删除，请刷新资料列表。");
    expect(describeLibraryFailure(new LibraryRequestError("Service unavailable", 503)).kind).toBe("unavailable");
    // 脱敏：凭据/令牌/URL 绝不回显到错误文本。
    const secretLeak = describeLibraryFailure(new LibraryRequestError(
      "拒绝 Bearer sk-1234567890abcdef 字段 token=abc123XYZ https://x.test/?key=SECRET99", 400, "LIBRARY_INVALID",
    ));
    expect(secretLeak.message).toBe("资料操作未成功，请检查后重试。");
    expect(secretLeak.message).not.toMatch(/sk-|abc123XYZ|SECRET99|x\.test|Bearer/);

    resetLibraryStores();
    const fresh = snapOf([{ ...PENDING_1, state: "active", version: 2 }]);
    const snapshot = vi.fn()
      .mockResolvedValueOnce(snapOf([PENDING_1]))
      .mockResolvedValueOnce(fresh)
      .mockResolvedValue(fresh);
    const mutate = vi.fn()
      .mockRejectedValueOnce(new LibraryRequestError("资料已更新，请刷新后重试。", 409, "LIBRARY_STALE"))
      .mockResolvedValueOnce({ saved: true as const, id: "p1" });
    const s = getLibraryStore("p1", { client: clientOf({ snapshot, mutate }) as never });
    await s.refresh();
    expect(await s.mutate({ action: "accept", id: "p1", version: 1 })).toBe(false);
    expect(s.getState().busy).toBe(false);
    expect(s.getState().message).toBeNull();
    expect(s.getState().error).toBe("资料已更新，请刷新后重试。");
    expect(s.getState().errorStatus).toBe(409);
    expect(s.getState().errorCode).toBe("LIBRARY_STALE");
    expect(s.getState().errorKind).toBe("stale");
    expect(snapshot).toHaveBeenCalledTimes(2); // 409 后自动对账重拉（busy 期间保持）
    expect(s.getState().snapshot?.items[0]).toMatchObject({ state: "active", version: 2 });
    expect(await s.mutate({ action: "accept", id: "p1", version: 2 })).toBe(true);
    expect(mutate).toHaveBeenCalledTimes(2);
    expect(mutate).toHaveBeenLastCalledWith({ action: "accept", id: "p1", version: 2, projectId: "p1" });
    expect(s.getState().message).toBe("已收录");
    expect(s.getState().error).toBeNull();
  });

  it("切项目与过期请求：旧项目迟到写入只落旧 store；过期刷新响应不覆盖较新快照", async () => {
    resetLibraryStores();
    let resolveOld: ((value: unknown) => void) | null = null;
    let resolveNew: ((value: unknown) => void) | null = null;
    const snapshot = vi.fn()
      .mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }))
      .mockImplementationOnce(() => new Promise(resolve => { resolveNew = resolve; }));
    const s = getLibraryStore("p1", { client: clientOf({ snapshot }) as never });
    const oldReq = s.refresh();
    const newReq = s.refresh();
    resolveNew!(snapOf([{ ...ACTIVE_A, id: "new", title: "较新资料" }]));
    await newReq;
    expect(s.getState().snapshot?.items[0]?.title).toBe("较新资料");
    expect(s.getState().loading).toBe(false);
    resolveOld!(snapOf([{ ...ACTIVE_A, id: "old", title: "过期资料" }]));
    await oldReq;
    expect(s.getState().snapshot?.items[0]?.title).toBe("较新资料");
    expect(s.getState().revision).toBe(1);

    resetLibraryStores();
    let resolveP1Mutate: ((value: { saved: true; id: string }) => void) | null = null;
    const p1mutate = vi.fn(() => new Promise<{ saved: true; id: string }>(resolve => { resolveP1Mutate = resolve; }));
    const p1snapshot = vi.fn()
      .mockResolvedValueOnce(snapOf([PENDING_1]))
      .mockResolvedValueOnce(snapOf([{ ...PENDING_1, state: "active", version: 2 }]));
    const p2snapshot = vi.fn(async () => snapOf([{ ...ACTIVE_A, id: "p2-a", title: "项目二资料" }]));
    const p1 = getLibraryStore("p1", { client: clientOf({ snapshot: p1snapshot, mutate: p1mutate }) as never });
    const p2 = getLibraryStore("p2", { client: clientOf({ snapshot: p2snapshot }) as never });
    await Promise.all([p1.refresh(), p2.refresh()]);
    const pendingWrite = p1.mutate({ action: "accept", id: "p1", version: 1 });
    expect(p1.getState().busy).toBe(true);
    await p2.refresh(); // 期间在另一个项目活动
    expect(p2.getState().snapshot?.items[0]?.title).toBe("项目二资料");
    expect(p1.getState().busy).toBe(true);
    resolveP1Mutate!({ saved: true, id: "p1" });
    await expect(pendingWrite).resolves.toBe(true);
    expect(p1mutate).toHaveBeenCalledWith({ action: "accept", id: "p1", version: 1, projectId: "p1" });
    expect(p1.getState().snapshot?.items[0]?.state).toBe("active");
    // 新项目 store 不被旧项目迟到响应污染。
    expect(p2.getState().snapshot?.items[0]?.title).toBe("项目二资料");
    expect(p2.getState().message).toBeNull();
    expect(p2.getState().busy).toBe(false);
  });

  it("UI 切项目：旧项目迟到写入回执不污染新项目界面，新项目仍显示自己的资料", async () => {
    resetLibraryStores();
    let resolveP1Mutate: ((value: { saved: true; id: string }) => void) | null = null;
    const p1mutate = vi.fn(() => new Promise<{ saved: true; id: string }>(resolve => { resolveP1Mutate = resolve; }));
    const p1snapshot = vi.fn()
      .mockResolvedValueOnce(snapOf([ACTIVE_A, PENDING_1]))
      .mockResolvedValueOnce(snapOf([ACTIVE_A, { ...PENDING_1, state: "active", version: 2 }]));
    const p2snapshot = vi.fn(async () => snapOf([{ ...ACTIVE_A, id: "p2-a", title: "项目二在用资料", location: "D:\\p2\\doc.md" }]));
    const s2context: RailContextDto = {
      ...context, sessionUid: "s2", hostSessionId: "h2", sessionTitle: "会话二", projectId: "p2", projectName: "项目二",
    };
    const m = railMocks({
      getContext: vi.fn(async (uid: string) => uid === "s2" ? s2context : context),
    });
    getLibraryStore("p1", { client: clientOf({ mutate: p1mutate, snapshot: p1snapshot }) as never });
    getLibraryStore("p2", { client: clientOf({ snapshot: p2snapshot }) as never });
    const store = createSidebarRailStore(m as unknown as RailClient, { uuid: () => "req-switch" });
    await store.setSessionUid("s1");
    render(<SidebarRailView store={store} />);
    await screen.findByText("在用规范", { selector: "strong" });
    fireEvent.click(screen.getByLabelText("筛选项目资料"));
    fireEvent.click(screen.getByRole("button", { name: /待确认 1/ }));
    const card = await screen.findByLabelText("资料-p1");
    fireEvent.click(within(card).getByRole("button", { name: "收录" }));
    expect(p1mutate).toHaveBeenCalledTimes(1);
    // 写入在途时切到项目二。
    await act(async () => { await store.setSessionUid("s2"); });
    expect(await screen.findByText("项目二在用资料", { selector: "strong" })).toBeTruthy();
    resolveP1Mutate!({ saved: true, id: "p1" });
    await waitFor(() => expect(p1snapshot).toHaveBeenCalledTimes(2));
    const p1store = getLibraryStore("p1");
    await waitFor(() => expect(p1store.getState().message).toBe("已收录"));
    expect(p1store.getState().busy).toBe(false);
    // 旧项目回执只落旧 store；当前项目界面与数据不受影响。
    expect(screen.getByText("项目二在用资料", { selector: "strong" })).toBeTruthy();
    expect(screen.queryByText("已收录")).toBeNull();
    expect(screen.queryByText("在用规范", { selector: "strong" })).toBeNull();
    expect(getLibraryStore("p2").getState().snapshot?.items[0]?.title).toBe("项目二在用资料");
    expect(getLibraryStore("p2").getState().message).toBeNull();
  });
});

describe("IN-015 两域校准：宿主嵌入项随官方令牌，SuperFish 自有界面保持 >=15px", () => {
  const dshRoot: string = process.env.DSH_SOURCE ?? "";
  if (!dshRoot) throw new Error("DSH_SOURCE environment variable is required");
  function readOfficial(rel: string): string {
    const file = join(dshRoot, rel);
    expect(existsSync(file), `缺少官方宿主源文件 ${file}`).toBe(true);
    return readFileSync(file, "utf8");
  }

  it("宿主域：转发文本与旁观 tooltip 复用官方 QuoteSelection/Tooltip 的令牌与间距，不写死字号覆盖宿主变化", () => {
    const quote = readOfficial("packages/session/message-quotes/src/client/QuoteSelection.module.css");
    const action = quote.match(/\.action\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(action.replace(/\s+/g, " ")).toContain("padding: 5px 10px");
    expect(action.replace(/\s+/g, " ")).toContain("font: var(--dsw-font-xs-13)");
    expect(action.replace(/\s+/g, " ")).toContain("background: transparent");
    expect(action.replace(/\s+/g, " ")).toContain("color: var(--dsw-alias-label-primary)");
    const focusHover = quote.match(/\.action:focus-visible\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(focusHover).toContain("var(--dsw-alias-button-floating-hover)");
    expect(quote).toContain(".action:hover");

    const tokens = readOfficial("packages/client/ui-theme/src/styles/gradient-shadow-text.css");
    expect(tokens).toContain("--dsw-font-xs-13: 13px/20px var(--dsw-font-family);");
    expect(tokens).toContain("--dsw-font-xs-13-font-weight: 400;");

    const sel = render(<SelectionForwardSlot readText={() => "一段选中的文字"} clearSelection={() => {}} dismiss={() => {}} />);
    const selCss = sel.container.querySelector("style")?.textContent ?? "";
    expect(selCss.replace(/\s+/g, " ")).toContain("font:var(--dsw-font-xs-13)");
    expect(selCss).toContain("padding:5px 10px");
    expect(selCss).toContain("color:var(--dsw-alias-label-primary)");
    expect(selCss).toContain("var(--dsw-alias-button-floating-hover)");
    expect(selCss).not.toMatch(/font-size\s*:\s*\d/);
    expect(selCss).not.toMatch(/#[0-9a-fA-F]{6}\b/);
    cleanup();

    const tooltip = readOfficial("packages/client/ui-primitives/src/client/Tooltip.module.css");
    const bubble = (tooltip.match(/\.bubble\s*\{([^}]*)\}/)?.[1] ?? "").replace(/\s+/g, " ");
    expect(bubble).toContain("padding: 3px 7px");
    expect(bubble).toContain("border-radius: var(--dsw-radius-sm)");
    expect(bubble).toContain("background: var(--dsw-alias-tooltip-bg)");
    expect(bubble).toContain("color: var(--dsw-alias-tooltip-label)");
    expect(bubble).toContain("font-size: 13px");
    expect(bubble).toContain("line-height: 20px");
    expect(bubble).toContain("pointer-events: none");
    expect(SPECTATE_TOOLTIP_CSS).toContain("font:var(--dsw-font-xs-13)");
    expect(SPECTATE_TOOLTIP_CSS).toContain("padding:3px 7px");
    expect(SPECTATE_TOOLTIP_CSS).toContain("border-radius:var(--dsw-radius-sm)");
    expect(SPECTATE_TOOLTIP_CSS).toContain("background:var(--dsw-alias-tooltip-bg)");
    expect(SPECTATE_TOOLTIP_CSS).toContain("color:var(--dsw-alias-tooltip-label)");
    expect(SPECTATE_TOOLTIP_CSS).toContain("pointer-events:none");
    expect(SPECTATE_TOOLTIP_CSS).not.toContain("box-shadow");
    expect(SPECTATE_TOOLTIP_CSS).not.toMatch(/font-size\s*:/);
    const rowActionSrc = readFileSync(join(ROOT, "src/client/spectate/RowAction.tsx"), "utf8");
    expect(rowActionSrc).toContain("className=\"sf-spectate-tooltip\"");
    expect(rowActionSrc).toContain("{SPECTATE_TOOLTIP_CSS}");
    expect(rowActionSrc).toContain("width: 24,");
    expect(rowActionSrc).toContain("height: 24,");
  });

  it("自有域：弹窗/旁观窗保持 >=15px 与 --sf-* 令牌；转发文本保留空选文真实反馈且不渲染按钮", () => {
    expect(SPECTATE_FONT_SIZE).toBeGreaterThanOrEqual(15);
    const ownSources = [
      "src/client/forward/SessionForwardDialog.tsx",
      "src/client/spectate/SpectateWindows.tsx",
      "src/client/spectate/SpectateMarkdown.tsx",
      "src/client/spectate/index.tsx",
    ];
    for (const rel of ownSources) {
      const text = readFileSync(join(ROOT, rel), "utf8");
      for (const m of text.matchAll(/font-size\s*:\s*(\d+(?:\.\d+)?)(px|em|rem|%)/g)) {
        expect(Number(m[1]), `${rel} font-size ${m[0]}`).toBeGreaterThanOrEqual(15);
      }
      for (const m of text.matchAll(/fontSize\s*:\s*(\d+(?:\.\d+)?)/g)) {
        expect(Number(m[1]), `${rel} fontSize ${m[0]}`).toBeGreaterThanOrEqual(15);
      }
    }
    const forward = readFileSync(join(ROOT, "src/client/forward/SessionForwardDialog.tsx"), "utf8");
    expect(forward).not.toContain("--dsw-alias-");
    expect(forward).toContain("--sf-surface");
    expect(readFileSync(join(ROOT, "src/client/spectate/RowAction.tsx"), "utf8")).not.toMatch(/#[0-9a-fA-F]{6}\b/);

    render(<SelectionForwardSlot readText={() => null} clearSelection={() => {}} dismiss={() => {}} />);
    expect(screen.getByTestId("selection-forward-slot-empty").textContent).toContain("没有读到选中的文字");
    expect(screen.queryByTestId("selection-forward-slot-button")).toBeNull();
  });
});

describe("全局字号四档：右栏资料与便签消费公共角色变量与回退值", () => {
  const TIERS = {
    15: { meta: 15, body: 15, title: 18, heading: 22 },
    16: { meta: 15, body: 16, title: 19, heading: 24 },
    18: { meta: 16, body: 18, title: 22, heading: 28 },
    20: { meta: 18, body: 20, title: 24, heading: 32 },
  } as const;
  type Tier = keyof typeof TIERS;
  type Role = keyof (typeof TIERS)[15];

  function ruleBodyOf(pattern: RegExp): string {
    // sidebarRailCss = railPrint（旧段）+ 现代皮肤层（后置覆盖）：同名规则取最后一条生效声明。
    const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`;
    const matches = Array.from(sidebarRailCss.matchAll(new RegExp(pattern.source, flags)));
    return matches.length ? matches[matches.length - 1]?.[1] ?? "" : "";
  }

  /** 解析 font-size：角色变量按四档代入；无 tier 时取回退值；数字字面量原样返回。 */
  function fontSizeValue(rule: string, tier?: Tier): number | null {
    const m = rule.match(/font-size\s*:\s*(var\(--sf-font-(meta|body|title|heading)\s*,\s*(\d+(?:\.\d+)?)px\)|(\d+(?:\.\d+)?)px)/);
    if (!m) return null;
    if (m[4]) return Number(m[4]);
    const role = m[2] as Role;
    return tier ? TIERS[tier][role] : Number(m[3]);
  }

  it("styles.ts 的 15px/16px 硬编码清零，正文/元信息/标题/页头角色变量+回退值；四档对资料与便签实际生效", () => {
    const src = readFileSync(join(ROOT, "src/client/sidebar-rail/styles.ts"), "utf8");
    expect(src).not.toContain("font-size:15px");
    expect(src).not.toContain("font-size:16px");
    for (const role of ["body", "meta", "title", "heading"] as const) expect(src).toContain(`var(--sf-font-${role},`);

    const cases: Array<[string, RegExp, Role]> = [
      ["资料标题", /\.sfr-desk \.sfr-materials-workbench \.sfr-material-head strong\s*\{([^}]*)\}/, "body"],
      ["资料摘要", /\.sfr-desk \.sfr-materials-workbench \.sfr-material-head \.sfr-ellipsis\s*\{([^}]*)\}/, "meta"],
      ["资料详情正文", /\.sfr-desk \.sfr-materials-workbench \.sfr-material-detail p\s*\{([^}]*)\}/, "body"],
      ["资料分组标题", /\.sfr-group-head-left\s*\{([^}]*)\}/, "title"],
      ["便签标题", /\.sfr-desk \.sfr-jot \.sfr-note-summary-title\s*\{([^}]*)\}/, "body"],
      ["便签摘要", /\.sfr-note-summary-sub\s*\{([^}]*)\}/, "meta"],
      ["便签正文", /\.sfr-desk \.sfr-jot \.sfr-note-field \.sfr-note-body\s*\{([^}]*)\}/, "body"],
      ["便签提示", /\.sfr-desk \.sfr-jot \.sfr-note-hint\s*\{([^}]*)\}/, "meta"],
      ["页签", /\.sfr-desk button\.sfr-tab\s*\{([^}]*)\}/, "meta"],
      ["未就绪页头", /\.sfr-desk \.sfr-session-gate h2\s*\{([^}]*)\}/, "heading"],
    ];
    for (const [label, pattern, role] of cases) {
      const rule = ruleBodyOf(pattern);
      expect(rule, `${label} 规则缺失`).not.toBe("");
      expect(rule, `${label} 应消费公共角色变量`).toContain(`var(--sf-font-${role},`);
      const fallback = fontSizeValue(rule);
      expect(fallback ?? 0, `${label} 回退值`).toBeGreaterThanOrEqual(15);
      for (const tier of [15, 16, 18, 20] as const) {
        expect(fontSizeValue(rule, tier), `${label}@${tier}`).toBe(TIERS[tier][role]);
        expect(fontSizeValue(rule, tier)!, `${label}@${tier} >=15`).toBeGreaterThanOrEqual(15);
      }
    }
    // 四档下核心阅读文字确实递增（15→16→18→20），不是固定 15px。
    for (const pattern of [
      /\.sfr-desk \.sfr-materials-workbench \.sfr-material-head strong\s*\{([^}]*)\}/,
      /\.sfr-desk \.sfr-jot \.sfr-note-summary-title\s*\{([^}]*)\}/,
      /\.sfr-desk \.sfr-jot \.sfr-note-field \.sfr-note-body\s*\{([^}]*)\}/,
    ]) {
      expect(([15, 16, 18, 20] as const).map(tier => fontSizeValue(ruleBodyOf(pattern), tier))).toEqual([15, 16, 18, 20]);
    }
    // 防右栏宽度裁剪：页签在窄栏/大字号可收缩并以省略号兜底，徽标不锁死高度，紧凑控件用 meta 角色。
    const tabRule = ruleBodyOf(/\.sfr-desk button\.sfr-tab\s*\{([^}]*)\}/);
    expect(tabRule).toContain("flex:0 1 auto");
    const tabLabel = ruleBodyOf(/\.sfr-desk \.sfr-tab-label\s*\{([^}]*)\}/);
    expect(tabLabel).toContain("flex:0 1 auto");
    expect(tabLabel).toContain("text-overflow:ellipsis");
    const badgeRule = ruleBodyOf(/\.sfr-desk \.sfr-tab \.sfr-badge\s*\{([^}]*)\}/);
    expect(badgeRule).toContain("font-size:var(--sf-font-meta, 15px)");
    expect(badgeRule).toContain("height:auto");
    expect(ruleBodyOf(/\.sfr-desk \.sfr-materials-workbench \.sfr-material-head \.sfr-ellipsis\s*\{([^}]*)\}/)).toContain("var(--sf-font-meta, 15px)");
  });
});

describe("成果需求首次回执：统一 CommissionDialog 内核，真实 initialReceipt 决定回执", () => {
  const project: N1ProjectDetail = {
    id: "p1", name: "放映周", description: "", rootPaths: [], archived: false, updatedAt: TS, sessionCount: 1,
    outcomeCounts: { pending: 0, running: 0, review: 0, blocked: 0, done: 0 }, goalContent: null, goalVersion: null,
  };
  const author: N1SessionBinding = {
    sessionUid: "author", hostSessionId: "host-author", name: "剪辑间", status: "idle",
    botId: "bot-author", botName: "导演", roleKey: "worker", roleLabel: "执行成员", roleTitle: "执行成员",
    streamId: null, streamName: null, locationGroup: "local", deviceId: null,
    executorKind: "dsh", executorModel: "对话一号", shareRule: "confirm_each", membershipId: null,
  };
  function outcome(over: Partial<N1OutcomeItem> = {}): N1OutcomeItem {
    return {
      id: "out-new", projectId: "p1", name: "海报主视觉", spec: "3 张 16:9 定稿", status: "pending",
      teamSessionUids: ["author"], versions: [], events: [], deliveryCount: 0, nudgeCount: 0, maxNudgeRounds: 2,
      blockReason: null, progressNote: null, updatedAt: TS, ...over,
    };
  }
  function receipt(over: Partial<N1PushReceipt> = {}): N1PushReceipt {
    return {
      requestedCount: 1, confirmedRunningCount: 1, queuedUnconfirmedCount: 0, failedCount: 0,
      perSession: [{ sessionUid: "author", status: "running", message: "会话已接收" }],
      honestSummary: "已创建成果需求《海报主视觉》：1 个会话已确认开跑。", ...over,
    };
  }

  it("纯函数：成功/排队/部分失败/旧服无回执/未选会话都不假报成功", () => {
    expect(describeOutcomeSavedNotice(outcome({ initialReceipt: receipt() }))).toEqual({
      tone: "ok", message: "已创建成果需求《海报主视觉》：1 个会话已确认开跑。",
    });
    const queued = describeOutcomeSavedNotice(outcome({
      initialReceipt: receipt({ confirmedRunningCount: 0, queuedUnconfirmedCount: 1, perSession: [{ sessionUid: "author", status: "queued_unconfirmed", message: "已入队" }], honestSummary: "已创建成果需求《海报主视觉》：1 个已入队，暂未确认开跑。" }),
    }));
    expect(queued.tone).toBe("warn");
    expect(queued.heading).toContain("1 个会话已入队");
    const failed = describeOutcomeSavedNotice(outcome({
      initialReceipt: receipt({ confirmedRunningCount: 0, failedCount: 1, perSession: [{ sessionUid: "author", status: "failed", message: "目标会话不可写" }], honestSummary: "已创建成果需求《海报主视觉》：1 个会话投递失败。" }),
    }));
    expect(failed.tone).toBe("danger");
    expect(failed.heading).toContain("1 个会话投递失败");
    expect(failed.message).toContain("投递失败");
    // 旧服：选了会话但无 initialReceipt / 字段不合法 → 未确认，不是投递成功。
    for (const receiptValue of [undefined, { requestedCount: 1 }, "garbage"]) {
      const oldServer = describeOutcomeSavedNotice(outcome({ initialReceipt: receiptValue } as Partial<N1OutcomeItem>));
      expect(oldServer.tone).toBe("warn");
      expect(oldServer.heading).toBe("需求已保存，投递结果未确认");
      expect(oldServer.message).toContain("不能视为投递成功");
    }
    const noTargets = describeOutcomeSavedNotice(outcome({ teamSessionUids: [] }));
    expect(noTargets.tone).toBe("ok");
    expect(noTargets.message).toContain("未选择承接会话，本次仅保存记录、未投递");
  });

  it("OutcomeRequestDialog 复用统一 CommissionDialog 内核且不再引用旧 RequirementForm，项目表单同样消费 CommissionFields", () => {
    const dialogSrc = readFileSync(join(ROOT, "src/client/sidebar-rail/OutcomeRequestDialog.tsx"), "utf8");
    expect(dialogSrc).toContain("import { CommissionDialog } from '../commission/CommissionDialog.tsx';");
    expect(dialogSrc).not.toMatch(/import\s*\{[^}]*RequirementForm/);
    expect(dialogSrc).not.toContain("stage-n1/project-follow/overview.tsx");
    expect(dialogSrc).not.toContain("<RequirementForm");
    expect((dialogSrc.match(/<CommissionDialog/g) ?? []).length).toBe(1);
    expect((dialogSrc.match(/client\.createOutcome\(/g) ?? []).length).toBe(1);
    expect((dialogSrc.match(/client\.pushOutcomeAsk\(/g) ?? []).length).toBe(1);
    const formSrc = readFileSync(join(ROOT, "src/client/stage-n1/project-follow/overview.tsx"), "utf8");
    expect(formSrc).toContain("export function RequirementForm({ workspace, item, cancel, saved, bots }");
    expect(formSrc).toContain("import { CommissionFields } from '../../commission/CommissionFields.tsx';");
    expect(formSrc).toContain("<CommissionFields");
  });

  const producer: N1SessionBinding = {
    ...author, sessionUid: "pm", hostSessionId: "host-pm", name: "统筹间",
    botId: "bot-pm", botName: "制片", roleKey: "pm", roleLabel: "项目经理", roleTitle: "项目经理",
  };

  async function mountOutcomesWithFetch(
    postItem: N1OutcomeItem,
    options: { askReceipt?: N1PushReceipt; sessions?: N1SessionBinding[] } = {},
  ) {
    const boundSessions = options.sessions ?? [author];
    const fetchMock = vi.fn(async (input: unknown, init?: { method?: string; body?: unknown }) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : String((input as { url?: string })?.url ?? input);
      const method = (init?.method ?? "GET").toUpperCase();
      const reply = (body: unknown, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
      if (url.includes("api.github.com")) return reply({ stargazers_count: 321 });
      if (url === "/superfish/api/n1/projects/p1" && method === "GET") return reply({ ok: true, data: project, error: null });
      if (url === "/superfish/api/n1/projects/p1/sessions" && method === "GET") return reply({ ok: true, data: boundSessions, error: null });
      if (url === "/superfish/api/n1/projects/p1/settings" && method === "GET") return reply({ ok: true, data: { managerSessionUid: null, maxNudgeRounds: 2 }, error: null });
      if (url === "/superfish/api/n1/projects/p1/outcomes" && method === "GET") return reply({ ok: true, data: [], error: null });
      if (url === "/superfish/api/n1/projects/p1/outcomes" && method === "POST") return reply({ ok: true, data: postItem, error: null });
      if (url === `/superfish/api/n1/outcomes/${postItem.id}/ask` && method === "POST") {
        return reply({ ok: true, data: { outcome: postItem, receipt: options.askReceipt ?? receipt() }, error: null });
      }
      return reply({ ok: true, data: [], error: null });
    });
    vi.stubGlobal("fetch", fetchMock);
    const ctx = await mountRail([ACTIVE_A]);
    await screen.findByText("在用规范", { selector: "strong" });
    fireEvent.click(screen.getByRole("button", { name: /^项目成果/ }));
    fireEvent.click(await screen.findByTestId("outcomes-new-request"));
    // 四件套读取期间显示轻量加载提示；统一 CommissionDialog 字段出现后即为表单就绪。
    const nameInput = await screen.findByLabelText("成果名称");
    const dialog = screen.getByRole("dialog");
    const specInput = within(dialog).getByLabelText("交付要求与验收约定");
    fireEvent.change(nameInput, { target: { value: "海报主视觉" } });
    fireEvent.change(specInput, { target: { value: "3 张 16:9 定稿" } });
    const targetUids = postItem.teamSessionUids.length > 0 ? postItem.teamSessionUids : ["author"];
    for (const uid of targetUids) {
      const session = boundSessions.find(item => item.sessionUid === uid) ?? author;
      fireEvent.click(within(dialog).getByRole("checkbox", { name: new RegExp(session.botName ?? session.name) }));
    }
    fireEvent.click(within(dialog).getByRole("button", { name: "创建需求" }));
    const postCalls = (path: string) => fetchMock.mock.calls
      .filter(([url, init]) => String(url) === path && (init as { method?: string } | undefined)?.method === "POST");
    const createPath = "/superfish/api/n1/projects/p1/outcomes";
    const askPath = `/superfish/api/n1/outcomes/${postItem.id}/ask`;
    return { fetchMock, postCalls, createPath, askPath, ...ctx };
  }

  it("真实部分失败回执：留在回执页不立即关窗，重试仅 /ask 不重复建单，点完成后才回传最终真实结果", async () => {
    const created = outcome({
      teamSessionUids: ["author", "pm"],
      status: "pending",
      initialReceipt: receipt({
        requestedCount: 2, confirmedRunningCount: 1, queuedUnconfirmedCount: 0, failedCount: 1,
        perSession: [
          { sessionUid: "author", status: "failed", message: "目标会话不可写" },
          { sessionUid: "pm", status: "running", message: "统筹会话已接收" },
        ],
        honestSummary: "已创建成果需求《海报主视觉》：1 个已确认开跑，1 个投递失败。",
      }),
    });
    const askReceipt = receipt({
      perSession: [{ sessionUid: "author", status: "running", message: "重试后已接收" }],
      honestSummary: "本次重试：1 个会话已确认开跑。",
    });
    const { store, postCalls, createPath, askPath } = await mountOutcomesWithFetch(created, {
      sessions: [author, producer], askReceipt,
    });

    // 部分失败绝不立即关窗，也不提前触发父层 onSaved 浮层或列表刷新。
    const receiptEl = await screen.findByTestId("commission-receipt");
    expect(receiptEl.getAttribute("data-kind")).toBe("partial-failure");
    expect(receiptEl.getAttribute("data-tone")).toBe("danger");
    expect(receiptEl.textContent).toContain("需求已保存，1 个会话投递失败");
    expect(receiptEl.textContent).toContain("目标会话不可写");
    expect(receiptEl.textContent).toContain("统筹会话已接收");
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(document.querySelector(".sf-feedback")).toBeNull();
    expect(store.getState().outcomes.filter).toBe("review");

    // 重试只向失败的会话发 /ask：绝不二次创建，也不打扰已开跑会话。
    fireEvent.click(screen.getByRole("button", { name: "重试失败会话" }));
    await waitFor(() => expect(screen.getByTestId("commission-receipt").getAttribute("data-kind")).toBe("running"));
    expect(postCalls(createPath)).toHaveLength(1);
    const asks = postCalls(askPath);
    expect(asks).toHaveLength(1);
    expect(JSON.parse(String((asks[0]?.[1] as { body?: unknown } | undefined)?.body))).toEqual({
      text: "请查收并按要求完成成果需求《海报主视觉》：本次只重新投递原需求，不新增或修改需求，请按原成果要求完成并交付。",
      targetSessionUids: ["author"],
      isRevision: false,
      intent: "redelivery",
    });
    // 重试成功后仍留在回执页等用户点「完成」，不自动关窗。
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(document.querySelector(".sf-feedback")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "完成" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(store.getState().outcomes.filter).toBe("active"));
    const card = await waitFor(() => {
      const el = document.querySelector(".sf-feedback");
      expect(el).toBeTruthy();
      return el as HTMLElement;
    });
    expect(card.getAttribute("data-tone")).toBe("ok");
    expect(within(card).getByRole("status").textContent).toContain("均已确认开跑");
    expect(card.textContent).not.toContain("投递失败");
    expect(postCalls(createPath)).toHaveLength(1);
    expect(postCalls(askPath)).toHaveLength(1);
  });

  it("失败回执用户不重试而主动关闭：原样回传真实 initialReceipt，独立浮层展示 danger 回执与真实摘要，不显示「已提出」成功", async () => {
    const failedSummary = "已创建成果需求《海报主视觉》：1 个会话投递失败（剪辑间：目标会话不可写）。";
    const created = outcome({
      teamSessionUids: ["author"],
      status: "pending",
      initialReceipt: receipt({
        confirmedRunningCount: 0, queuedUnconfirmedCount: 0, failedCount: 1,
        perSession: [{ sessionUid: "author", status: "failed", message: "目标会话不可写" }],
        honestSummary: failedSummary,
      }),
    });
    const { store, postCalls, createPath, askPath } = await mountOutcomesWithFetch(created);
    await screen.findByTestId("commission-receipt");
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("需求已保存，1 个会话投递失败")).toBeTruthy();
    expect(screen.queryByLabelText("成果名称")).toBeNull(); // 回执态不再是表单，仍不立即关窗。

    fireEvent.click(within(dialog).getByRole("button", { name: "关闭" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const card = await waitFor(() => {
      const el = document.querySelector(".sf-feedback");
      expect(el).toBeTruthy();
      return el as HTMLElement;
    });
    expect(card.getAttribute("data-tone")).toBe("danger");
    expect(card.closest(".sfr-results")).toBeNull();
    expect(card.closest(".sf-feedback-stack")).not.toBeNull();
    expect(within(card).getByRole("alert").textContent).toContain("1 个会话投递失败");
    expect(card.textContent).toContain(failedSummary);
    expect(card.textContent).not.toContain("已提出成果需求");
    await waitFor(() => expect(store.getState().outcomes.filter).toBe("active"));
    expect(postCalls(createPath)).toHaveLength(1);
    expect(postCalls(askPath)).toHaveLength(0);
  });

  it("旧服无 initialReceipt：留回执页标 warn 未确认不假报成功；显式重推仅走 /ask，完成后回传真实开跑回执", async () => {
    const legacy = outcome({ teamSessionUids: ["author"], status: "pending" });
    const runningAfterAsk = receipt({ honestSummary: "已创建成果需求《海报主视觉》：重推后 1 个会话已确认开跑。" });
    const { store, postCalls, createPath, askPath } = await mountOutcomesWithFetch(legacy, { askReceipt: runningAfterAsk });

    const receiptEl = await screen.findByTestId("commission-receipt");
    expect(receiptEl.getAttribute("data-kind")).toBe("unconfirmed");
    expect(receiptEl.getAttribute("data-tone")).toBe("warn");
    expect(receiptEl.textContent).toContain("需求已保存，投递结果未确认");
    expect(receiptEl.textContent).toContain("不能视为投递成功");
    expect(receiptEl.textContent).toContain("当前服务未返回该会话的投递结果");
    expect(receiptEl.textContent).not.toContain("已确认开跑");
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(document.querySelector(".sf-feedback")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "重新推送并获取回执" }));
    await waitFor(() => expect(screen.getByTestId("commission-receipt").getAttribute("data-kind")).toBe("running"));
    expect(postCalls(askPath)).toHaveLength(1);
    expect(postCalls(createPath)).toHaveLength(1);
    expect(screen.getByRole("dialog")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "完成" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const card = await waitFor(() => {
      const el = document.querySelector(".sf-feedback");
      expect(el).toBeTruthy();
      return el as HTMLElement;
    });
    expect(card.getAttribute("data-tone")).toBe("ok");
    expect(within(card).getByRole("status").textContent).toContain("已确认开跑");
    await waitFor(() => expect(store.getState().outcomes.filter).toBe("active"));
  });

  it("旧服无 initialReceipt：已选承接会话未确认时不自动关窗，用户点完成后回执为 warn 未确认且绝不显示投递成功", async () => {
    const legacy = outcome({ teamSessionUids: ["author"], status: "pending" });
    const { postCalls, createPath, askPath } = await mountOutcomesWithFetch(legacy);
    await screen.findByTestId("commission-receipt");
    expect(screen.getByTestId("commission-receipt").getAttribute("data-kind")).toBe("unconfirmed");
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(document.querySelector(".sf-feedback")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "完成" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const card = await waitFor(() => {
      const el = document.querySelector(".sf-feedback");
      expect(el).toBeTruthy();
      return el as HTMLElement;
    });
    expect(card.getAttribute("data-tone")).toBe("warn");
    expect(within(card).getByRole("alert").textContent).toContain("需求已保存，投递结果未确认");
    expect(card.textContent).toContain("不能视为投递成功");
    expect(card.textContent).not.toContain("已确认开跑");
    expect(within(card).queryByRole("status")).toBeNull();
    expect(postCalls(createPath)).toHaveLength(1);
    expect(postCalls(askPath)).toHaveLength(0);
  });
});
