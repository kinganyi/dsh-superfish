// @vitest-environment jsdom
/**
 * soul-rail-redesign 组件契约测试（IN-056 提示词与眼睛开关、随身球新皮肤与死链修复、转发弹窗底座统一）。
 * 全部为新增测试，不修改任何既有测试文件。
 */
import { createElement, type ReactElement } from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SidebarRailView } from "../src/client/sidebar-rail/index.tsx";
import { createSidebarRailStore } from "../src/client/sidebar-rail/store.ts";
import { clearRememberedViewTabs } from "../src/client/sidebar-rail/state.ts";
import { getLibraryStore, resetLibraryStores } from "../src/client/library-core/store.ts";
import { setActiveHostDraftWriter } from "../src/client/forward/hostDraftWriter.ts";
import { SessionForwardDialog } from "../src/client/forward/SessionForwardDialog.tsx";
import { CompanionOrb, SelfSideTabView, computeBubbleSafePlacement } from "../src/client/agent/overlay/CompanionOrb.tsx";
import { openCompanionSourceByDefault, registerHomeOverlay } from "../src/client/agent/overlay/registerHomeOverlay.ts";
import { setOrbVisible } from "../src/client/agent/overlay/orbVisibility.ts";
import { SELF_SIDE_TAB_CSS } from "../src/client/agent/overlay/orbStyles.ts";
import { SelectionForwardSlot } from "../src/client/native-slots/SelectionForwardSlot.tsx";
import {
  NavigatorProvider,
  ackPendingDeepLink,
  clearDeepLinkQueue,
  onSfNavigateEvent,
  peekDeepLinkQueue,
  type SfNavTarget,
  type SuperfishNavigator,
} from "../src/client/platform/navigator.ts";
import type { PortableSourceRef } from "../src/client/agent/types.ts";
import type { RailClient } from "../src/client/sidebar-rail/client.ts";
import type { RailContextDto } from "../src/shared/sidebar-rail-contract.ts";

const HIDE_KEY = "superfish.rail.materials.hideContent";
const TS = "2026-12-30T10:00:00.000Z";

const context: RailContextDto = {
  sessionUid: "s1", hostSessionId: "h1", sessionTitle: "会话一", projectId: "p1", projectName: "海岸画册视觉",
  botId: "b1", botName: "小鲸", role: "worker", roleLabel: "执行", streamId: "st1", executorLabel: "本机",
  mountedFunctions: [], pendingCount: 0,
};

const ITEMS = [
  { version: 1, account: "", note: "现行资料说明", links: [], source: "owner", sessionId: null, botId: null, updatedAt: TS, environment: "本机", id: "d1", kind: "document", title: "春季画册主视觉需求原话与验收", state: "active", location: "docs/春季画册主视觉需求.md" },
  { version: 1, account: "", note: "材质建议统一为哑光纸纹", links: [], source: "session", sessionId: "s1", botId: null, updatedAt: TS, environment: "会话", id: "p1", kind: "document", title: "体验设计师视觉走查笔记", state: "pending", location: "" },
  { version: 1, account: "", note: "伙伴提议的打样链接", links: [], source: "agent", sessionId: "s1", botId: null, updatedAt: TS, environment: "外部", id: "p2", kind: "service", title: "印厂在线打样确认入口", state: "pending", location: "https://print-demo.example.com/proof" },
];

const FWD_SESSIONS = [
  { sessionId: "host-a", sessionUid: "u-a", title: "画册主视觉与交互走查", botName: "产品经理", projectKey: "coast", status: "active", lastSeenAt: "2026-12-30T11:00:00.000Z" },
  { sessionId: "host-b", sessionUid: "u-b", title: "印厂打样与材质核对", botName: "印前伙伴", projectKey: "coast", status: "active", lastSeenAt: "2026-12-30T10:00:00.000Z" },
];

function apiOk(data: unknown) {
  return { ok: true, status: 200, json: async () => ({ ok: true, data }) } as unknown as Response;
}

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

function makeRailMocks(over: Record<string, unknown> = {}) {
  return {
    getContext: vi.fn(async () => context),
    getContextReceipt: vi.fn(async () => ({})),
    listFunctions: vi.fn(async () => ({ items: [] })),
    mountFunction: vi.fn(), unmountFunction: vi.fn(),
    listOutcomes: vi.fn(async () => ({ items: [], total: 0, filter: "review" as const })),
    listNotes: vi.fn(async () => ({ items: [], total: 0 })),
    createNote: vi.fn(), updateNote: vi.fn(), deleteNote: vi.fn(), restoreNote: vi.fn(), sendNote: vi.fn(),
    syncNotes: vi.fn(), searchMaterials: vi.fn(), getMaterialDetail: vi.fn(), authorizeMaterial: vi.fn(),
    deliverBasket: vi.fn(), listInbox: vi.fn(async () => ({ items: [], pendingCount: 0, notes: [] })),
    answerQuestion: vi.fn(), decideApproval: vi.fn(),
    getArtifactSnapshot: vi.fn(), captureArtifactSnapshot: vi.fn(), reviewAnnotation: vi.fn(),
    listProjectSessions: vi.fn(async () => []),
    ...over,
  };
}

function installBaseFetch(extra?: (url: string, init?: RequestInit) => Promise<Response | null> | Response | null) {
  const calls: Array<{ url: string; method: string; body?: unknown }> = [];
  const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : String((input as { url?: string }).url ?? input);
    let parsedBody: unknown;
    if (typeof init?.body === "string") { try { parsedBody = JSON.parse(init.body); } catch { parsedBody = init.body; } }
    calls.push({ url, method: (init?.method ?? "GET").toUpperCase(), body: parsedBody });
    if (extra) {
      const hit = await extra(url, init);
      if (hit) return hit;
    }
    if (url.includes("api.github.com")) {
      return { ok: true, status: 200, json: async () => ({ stargazers_count: 321 }) } as unknown as Response;
    }
    if (url.includes("/agent-links/catalog")) {
      return apiOk({ devices: [{ deviceId: "local", label: "本机", online: true }], entries: [], directReady: true, commandReady: true });
    }
    if (url.includes("/agent-links/binding")) return apiOk({ binding: null });
    if (url.includes("/sessions")) {
      return { ok: true, status: 200, json: async () => ({ ok: true, data: FWD_SESSIONS }) } as unknown as Response;
    }
    if (url.includes("/home/companion-bubble/settings")) return apiOk({ ok: true, settings: {} });
    if (url.includes("/home/companion-bubble/send")) {
      return apiOk({ reply: "我收到啦，这是随身回复。" });
    }
    if (url.includes("/home/portable-history")) return apiOk({ items: [] });
    if (url.includes("/home/companion-bubble")) return apiOk({ messages: [], settings: {} });
    return apiOk({ items: [], total: 0 });
  });
  vi.stubGlobal("fetch", fetchMock);
  return { fetchMock, calls };
}

async function setupRail(items = ITEMS) {
  installBaseFetch();
  const m = makeRailMocks();
  const lib = {
    snapshot: vi.fn(async () => ({ items, projects: [], members: [], supported: true, sources: [] })),
    mutate: vi.fn(async () => ({ saved: true as const, id: "x" })),
    source: vi.fn(async () => ({ title: "项目规范", text: "正文预览", truncated: false })),
    authorizeForSession: vi.fn(async () => ({ ok: true, message: "已授权", credentialExposed: false as const })),
  };
  resetLibraryStores();
  getLibraryStore("p1", { client: lib as never });
  const store = createSidebarRailStore(m as unknown as RailClient, { uuid: () => "r1" });
  await store.setSessionUid("s1");
  render(<SidebarRailView store={store} />);
  await screen.findByText("春季画册主视觉需求原话与验收", { selector: "strong" });
  return { m, lib, store };
}

beforeEach(() => {
  const storage = memoryStorage();
  Object.defineProperty(window, "localStorage", { value: storage, configurable: true });
  try { Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true }); } catch { /* same ref */ }
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  clearDeepLinkQueue();
  clearRememberedViewTabs();
  resetLibraryStores();
  setActiveHostDraftWriter(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("IN-056 项目资料工具行：筛选、眼睛、管理、更多里的「提示词」一个不漏", () => {
  it("工具行子元素顺序严格为 筛选 → 眼睛 → 管理 → 更多，提示词唯一且在更多菜单内", async () => {
    await setupRail();
    const eye = screen.getByTestId("materials-eye-toggle") as HTMLButtonElement;
    const manage = screen.getByRole("button", { name: "打开完整资料管理台" });
    const toolbar = eye.parentElement as HTMLElement;
    expect(toolbar.className).toContain("sfr-row");
    expect(toolbar.className).toContain("sfr-find");
    expect(toolbar.style.position).toBe("relative");
    expect(toolbar.style.flexWrap).toBe("nowrap");
    expect(eye.getAttribute("aria-label")).toBe("隐藏条目内容");
    expect(eye.className).toContain("sf-btn");
    expect(eye.className).toContain("sf-btn-sm");
    expect(eye.className).toContain("sfr-eye-toggle");

    const sieve = toolbar.querySelector("details.sfr-sieve") as HTMLElement;
    const moreMenu = toolbar.querySelector("details.sfr-more-menu") as HTMLDetailsElement;
    expect(sieve.parentElement).toBe(toolbar);
    expect(manage.parentElement).toBe(toolbar);
    expect(moreMenu.parentElement).toBe(toolbar);
    const kids = Array.from(toolbar.children);
    expect(kids[0]).toBe(sieve);
    expect(kids.indexOf(eye)).toBeLessThan(kids.indexOf(manage));
    expect(kids.indexOf(manage)).toBeLessThan(kids.indexOf(moreMenu));
    // IN-020 默认状态「在用」：3 条资料里 1 条在用，摘要显示 1 个生效筛选 · 1 条可见。
    expect(screen.getByLabelText("筛选项目资料").textContent).toBe("筛选 · 1 · 1 条");

    const guides = screen.getAllByRole("button", { name: "提示词", hidden: true });
    expect(guides).toHaveLength(1);
    const guide = guides[0] as HTMLButtonElement;
    expect(guide.getAttribute("aria-label")).toBe("提示词");
    expect(guide.textContent).toBe("提示词");
    expect(guide.getAttribute("title")).toBe("把项目资料使用教程放入当前会话输入框（追加不覆盖）");
    expect(guide.closest(".sfr-more-menu")).toBe(moreMenu);
    expect(kids.includes(guide)).toBe(false);

    // 新增与搜索入口保留
    expect(screen.getByLabelText("搜索资料").getAttribute("placeholder")).toBe("搜索资料、路径…");
    expect(screen.getByRole("button", { name: "新增资料" }).className).toContain("sfr-plus");
    expect(document.querySelector(".sfr-materials-workbench")?.parentElement?.getAttribute("data-testid")).toBe("sidebar-rail");
  });

  it("眼睛隐藏态移除 .sfr-ellipsis 保留 strong 标题与待确认收录/忽略操作", async () => {
    const { lib } = await setupRail();
    expect(document.querySelectorAll(".sfr-material-head .sfr-ellipsis").length).toBeGreaterThan(0);
    // 默认在用只显示在用资料；主动切到待确认再验证收录/忽略。
    fireEvent.click(screen.getByLabelText("筛选项目资料"));
    fireEvent.click(screen.getByRole("button", { name: /待确认 2/ }));
    const eye = screen.getByTestId("materials-eye-toggle");
    fireEvent.click(eye);
    expect(eye.getAttribute("aria-label")).toBe("隐藏条目内容");
    expect(document.querySelectorAll(".sfr-material-head .sfr-ellipsis")).toHaveLength(0);
    expect(screen.getByText("体验设计师视觉走查笔记", { selector: "strong" })).toBeTruthy();
    const p1 = screen.getByLabelText("资料-p1");
    fireEvent.click(within(p1).getByRole("button", { name: "收录" }));
    // IN-013：缺省 projectId 由 library-core store 补当前项目。
    await waitFor(() => expect(lib.mutate).toHaveBeenCalledWith({ action: "accept", id: "p1", version: 1, projectId: "p1" }));
    fireEvent.click(eye);
    expect(document.querySelectorAll(".sfr-material-head .sfr-ellipsis").length).toBeGreaterThan(0);
    expect(localStorage.getItem(HIDE_KEY)).toBe("0");
  });

  it("提示词成功写入时不出现「复制提示词」，失败时给出精确名为「复制提示词」的兜底按钮", async () => {
    const okWriter = vi.fn(async () => ({ ok: true as const, via: "host" as const, message: "已写入" }));
    setActiveHostDraftWriter(okWriter);
    await setupRail();
    const summary = screen.getByLabelText("更多资料操作");
    fireEvent.click(summary);
    fireEvent.click(screen.getByRole("button", { name: "提示词", hidden: true }));
    const okFeedback = await screen.findByText("已把使用教程追加到当前会话输入框，可继续补充要求后发送。");
    expect(okFeedback.getAttribute("role")).toBe("status");
    expect(okFeedback.closest(".sf-feedback")).toBeTruthy();
    expect(okWriter).toHaveBeenCalledTimes(1);
    expect(okWriter.mock.calls[0]?.[0]).toBe("h1");
    expect(screen.queryByRole("button", { name: "复制提示词" })).toBeNull();

    cleanup();
    const failWriter = vi.fn(async () => ({ ok: false as const, message: "目标会话暂不可写" }));
    setActiveHostDraftWriter(failWriter);
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    await setupRail();
    fireEvent.click(screen.getByLabelText("更多资料操作"));
    fireEvent.click(screen.getByRole("button", { name: "提示词", hidden: true }));
    const copyBtn = await screen.findByRole("button", { name: "复制提示词" });
    expect(copyBtn.getAttribute("data-testid")).toBe("materials-guide-copy");
    expect(screen.getByRole("button", { name: "重试写入" })).toBeTruthy();
    fireEvent.click(copyBtn);
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(/已复制提示词，可粘贴到当前会话输入框/)).toBeTruthy();
  });

  it("分组标题承载待确认状态，资料行不再被重复待确认挤断标题", async () => {
    await setupRail();
    // 默认在用；切到全部让待确认与在用分组同时出现。
    fireEvent.click(screen.getByLabelText("筛选项目资料"));
    fireEvent.click(screen.getByRole("button", { name: /全部 3/ }));
    expect(screen.getByText("待你确认")).toBeTruthy();
    expect(screen.getByText("资料列表")).toBeTruthy();
    const pendingCard = screen.getByLabelText("资料-p1");
    const head = pendingCard.querySelector(".sfr-material-head") as HTMLElement;
    expect(head.querySelector(".sfr-kind")?.textContent).toBe("待确认");
    expect(head.querySelector(".sfr-ellipsis")?.textContent).toBe("材质建议统一为哑光纸纹");
  });
});

describe("SelectionForwardSlot：宿主原生域与官方「引用文本」同一套官方令牌（IN-015）", () => {
  it("保留透明底、无边框，字体与间距随官方令牌而非写死字号", () => {
    const { container } = render(<SelectionForwardSlot readText={() => "一段选中的文字"} clearSelection={() => {}} dismiss={() => {}} />);
    const btn = container.querySelector("button.sf-sel-forward-btn") as HTMLButtonElement;
    expect(btn).toBeTruthy();
    expect(btn.textContent).toBe("转发文本");
    expect(btn.getAttribute("aria-label")).toBe("转发文本");
    const css = container.querySelector("style")?.textContent ?? "";
    expect(css).toContain("font:var(--dsw-font-xs-13)");
    expect(css).toContain("padding:5px 10px");
    expect(css).toContain("color:var(--dsw-alias-label-primary)");
    expect(css).toContain("var(--dsw-alias-button-floating-hover)");
    expect(css).toContain("background:transparent");
    expect(css).not.toMatch(/font-size\s*:/);
    expect(css).not.toMatch(/#[0-9a-fA-F]{6}\b/);
  });
});

describe("CompanionOrb 第 3 门禁：无多余 dialog、单行图标头、自动滚底、来源真导航、历史抽屉 SfDialog", () => {
  it("收起与展开气泡时均无可见 role=dialog；打开历史抽屉恰好 1 个 modal dialog，Esc 可关", async () => {
    installBaseFetch();
    render(<CompanionOrb containerMode="fixed" initialUnreadCount={2} />);
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(0);
    const orb = screen.getByTestId("companion-orb");
    expect(orb.style.width).toBe("48px");
    expect(orb.style.height).toBe("48px");
    expect(orb.style.pointerEvents).toBe("auto");
    expect(screen.getByTestId("companion-orb-badge").textContent).toBe("2");

    fireEvent.click(orb);
    const bubble = screen.getByTestId("companion-bubble");
    expect(bubble.style.width).toBe("360px");
    expect(bubble.style.height).toBe("480px");
    expect(bubble.style.pointerEvents).toBe("auto");
    expect(bubble.getAttribute("role")).toBeNull();
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(0);
    expect(bubble.textContent).toContain("超级肥鱼 · 随身");

    const historyBtn = screen.getByTestId("companion-bubble-history-btn");
    expect(historyBtn.getAttribute("aria-label")).toBe("随身聊天记录");
    expect(screen.getByTestId("companion-bubble-hide").getAttribute("aria-label")).toBe("隐藏随身球");
    expect(screen.getByTestId("companion-bubble-close").getAttribute("aria-label")).toBe("收起随身气泡");

    fireEvent.click(historyBtn);
    await screen.findByTestId("portable-history-drawer");
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    expect(screen.getByRole("dialog", { name: "随身聊天记录" })).toBeTruthy();
    expect((screen.getByTestId("companion-setting-keep-main-clean") as HTMLInputElement).checked).toBe(true);
    expect((screen.getByTestId("companion-setting-record-memory") as HTMLInputElement).checked).toBe(true);
    expect(screen.getByTestId("portable-history-search").getAttribute("placeholder")).toBe("输入关键字搜索随身对话");
    expect(screen.getByTestId("portable-merge-to-main").textContent).toContain("搬到主页聊");

    fireEvent.keyDown(document.querySelector('[role="dialog"]') as HTMLElement, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("portable-history-drawer")).toBeNull());
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(0);
  });

  it("气泡打开与收到新消息时滚动容器自动滚到底，最后一条消息不被输入框裁掉", async () => {
    let scrollHeightNow = 0;
    const initialMsgs = [
      { id: "m1", role: "user", text: "印厂那边确认用哪一种纸了吗？" },
      { id: "m2", role: "assistant", text: "还在等你拍板：A 是米白特种纸，B 是超感纸。我推荐 A。" },
    ];
    installBaseFetch((url, init) => {
      if (url.includes("/home/companion-bubble/send") && (init?.method ?? "POST") === "POST") {
        return apiOk({ reply: "收到，第二条新回复也已完整送达。" });
      }
      if (url.includes("/home/companion-bubble") && (!init?.method || init.method === "GET")) {
        return apiOk({ messages: initialMsgs, settings: {} });
      }
      return null;
    });

    render(<CompanionOrb containerMode="fixed" />);
    fireEvent.click(screen.getByTestId("companion-orb"));
    const box = screen.getByTestId("companion-bubble-messages");
    Object.defineProperty(box, "scrollHeight", { configurable: true, get: () => scrollHeightNow });
    scrollHeightNow = 1280;
    await screen.findByText(/我推荐 A。/);
    await waitFor(() => expect(box.scrollTop).toBe(1280));

    scrollHeightNow = 1720;
    fireEvent.change(screen.getByTestId("companion-bubble-input"), { target: { value: "那就先按 A 准备打样清单" } });
    const sendBtn = screen.getByTestId("companion-bubble-send");
    expect(sendBtn.className).toContain("sf-btn-primary");
    fireEvent.click(sendBtn);
    await screen.findByText("收到，第二条新回复也已完整送达。");
    await waitFor(() => expect(box.scrollTop).toBe(1720));

    const input = screen.getByTestId("companion-bubble-input");
    expect(input.getAttribute("placeholder")).toBe("问点项目上的事…");
    expect(input.getAttribute("aria-label")).toBe("随身短聊输入框");
    expect(input.parentElement).toBe(sendBtn.parentElement);
  });

  it("「查看来源」死链修复：无 onOpenSource 时 sessionId 走导航器，外链 jumpUrl 调 window.open", async () => {
    const navigate = vi.fn();
    const mockNav: SuperfishNavigator = { navigate, onNavigate: () => () => {} };
    installBaseFetch((url) => {
      if (url.includes("/home/companion-bubble") && !url.includes("send") && !url.includes("settings")) {
        return apiOk({
          messages: [
            { id: "a1", role: "assistant", text: "这条带会话出处。", source: { sourceLabel: "会话甲", sessionId: "sess-src-77" } },
            { id: "a2", role: "assistant", text: "这条带外部网页出处。", source: { sourceLabel: "网页文档", jumpUrl: "https://example.local/spec" } },
          ],
          settings: {},
        });
      }
      return null;
    });
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);

    render(
      <NavigatorProvider value={mockNav}>
        <CompanionOrb containerMode="fixed" />
      </NavigatorProvider>,
    );
    fireEvent.click(screen.getByTestId("companion-orb"));
    await screen.findByText("这条带会话出处。");
    const links = screen.getAllByTestId("companion-source-link");
    expect(links.length).toBe(2);

    fireEvent.click(links[0]!);
    expect(navigate).toHaveBeenCalledWith(expect.objectContaining({ type: "session", sessionId: "sess-src-77" }));

    fireEvent.click(links[1]!);
    expect(openSpy).toHaveBeenCalledWith("https://example.local/spec", "_blank", "noopener,noreferrer");
  });

  it("SelfSideTabView 保留 testid、输入框 aria 与发送逻辑；onOpenHome 按 prop 条件渲染，统一令牌无 hex", async () => {
    installBaseFetch();
    const first = render(<SelfSideTabView />);
    expect(screen.getByTestId("self-side-tab")).toBeTruthy();
    const input = screen.getByLabelText("右栏随身短聊输入");
    expect(input.getAttribute("placeholder")).toBe("和她简单说两句…");
    expect(screen.getByRole("button", { name: "发送" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "打开她主页" })).toBeNull();
    first.unmount();

    const onOpenHome = vi.fn();
    render(<SelfSideTabView onOpenHome={onOpenHome} />);
    fireEvent.click(screen.getByRole("button", { name: "打开她主页" }));
    expect(onOpenHome).toHaveBeenCalledTimes(1);
    expect(SELF_SIDE_TAB_CSS).not.toMatch(/#[0-9a-fA-F]{3,6}\b/);
  });
});

describe("SessionForwardDialog 第 4 门禁：SfDialog 原生皮肤、令牌下拉、SfButton 主次分明且绝不自动直发", () => {
  it("来源卡/附言/目标触发器/底栏结构与样式符合新规范，全程无自动投递 POST", async () => {
    const { calls } = installBaseFetch();
    const writer = vi.fn(async () => ({ ok: true as const, via: "host" as const, message: "已写入草稿" }));
    const onClose = vi.fn();
    render(
      <SessionForwardDialog
        open selectedText="留白够不够" sourceLabel="当前会话选段" currentHostSessionId="sess-self"
        hostDraftWriter={writer} onClose={onClose}
      />,
    );
    await waitFor(() => expect(screen.getAllByTestId("session-forward-item").length).toBe(2));

    const dialog = screen.getByTestId("session-forward-dialog");
    expect(within(dialog).getByRole("heading", { name: "转到会话" })).toBeTruthy();
    const card = screen.getByTestId("session-forward-source-card");
    expect(card.textContent).toContain("来源：当前会话选段");
    expect(card.textContent).toContain("共 5 字");
    expect(card.textContent).toContain("留白够不够");
    expect(card.className).toContain("sf-native-fwd-source-card");

    const note = screen.getByTestId("session-forward-note");
    expect(note.getAttribute("placeholder")).toBe("给这段内容加一句说明");
    expect(note.closest("label")?.textContent).toBe("附言（可选）");

    const trigger = screen.getByTestId("session-forward-trigger") as HTMLButtonElement;
    expect(trigger.getAttribute("aria-haspopup")).toBe("listbox");
    expect(trigger.getAttribute("data-sf-autofocus")).toBe("true");
    expect(trigger.querySelector(".sf-native-fwd-caret svg")).toBeTruthy();

    const sendBtn = screen.getByTestId("session-forward-send") as HTMLButtonElement;
    const draftBtn = screen.getByTestId("session-forward-draft") as HTMLButtonElement;
    expect(sendBtn.getAttribute("data-variant")).toBe("secondary");
    expect(draftBtn.getAttribute("data-variant")).toBe("primary");
    expect(sendBtn.textContent).toBe("直接发送");
    expect(draftBtn.textContent).toBe("发送到对话框");
    expect(dialog.querySelectorAll(".sf-btn-primary")).toHaveLength(1);
    expect(screen.getByText("默认放进草稿，不自动发送")).toBeTruthy();
    expect(sendBtn.disabled).toBe(true);
    expect(draftBtn.disabled).toBe(true);

    fireEvent.click(trigger);
    const dropdown = screen.getByTestId("session-forward-dropdown");
    expect(dropdown.getAttribute("data-sf-portal-root")).toBe("");
    expect(dropdown.getAttribute("data-sf-portal-kind")).toBe("forward-dropdown");
    expect(dropdown.style.getPropertyValue("--sf-surface")).not.toBe("");
    expect(dropdown.style.colorScheme).toBe("light");

    fireEvent.click(screen.getAllByTestId("session-forward-item")[0]!);
    expect(trigger.getAttribute("data-session-uid")).toBe("u-a");
    expect(draftBtn.disabled).toBe(false);
    expect(sendBtn.disabled).toBe(false);

    // 未点击任何提交按钮前绝不发任何投递 POST
    expect(calls.filter(c => c.url.includes("/w24-forward/deliver"))).toHaveLength(0);
    expect(calls.filter(c => c.method === "POST")).toHaveLength(0);

    fireEvent.click(draftBtn);
    await waitFor(() => expect(writer).toHaveBeenCalledTimes(1));
    expect(writer.mock.calls[0]?.[0]).toBe("host-a");
    expect(calls.filter(c => c.url.includes("/w24-forward/deliver"))).toHaveLength(0);

    // CSS 无宿主 --dsw-alias 覆盖与 SfDialog 头部抹皮规则
    const ownCss = dialog.querySelector('[data-testid="session-forward-body"] style')?.textContent
      ?? dialog.querySelector("style")?.textContent ?? "";
    expect(ownCss).toContain(".sf-native-fwd-dropdown{");
    expect(ownCss).not.toContain("--dsw-alias-");
    expect(ownCss).not.toContain(".sf-native-fwd-modal .sf-dialog-head");
  });

  it("写入草稿失败时错误框走 --sf-danger-soft/--sf-danger 令牌并保留 testid 与 role=alert", async () => {
    installBaseFetch();
    const writer = vi.fn(async () => ({ ok: false as const, message: "目标会话正在提交消息" }));
    render(
      <SessionForwardDialog
        open selectedText="正文" sourceLabel="便签" currentHostSessionId="sess-self"
        hostDraftWriter={writer} onClose={() => {}}
      />,
    );
    await waitFor(() => expect(screen.getAllByTestId("session-forward-item").length).toBe(2));
    fireEvent.click(screen.getAllByTestId("session-forward-item")[0]!);
    fireEvent.click(screen.getByTestId("session-forward-draft"));
    const err = await screen.findByTestId("session-forward-error");
    expect(err.getAttribute("role")).toBe("alert");
    expect(err.textContent).toContain("目标会话正在提交消息");
    expect(err.style.background).toContain("var(--sf-danger-soft)");
    expect(err.style.color).toContain("var(--sf-danger)");
  });
});

describe("会话模式外层容器精修：AgentLinkPanel props 原样、折叠说明可用", () => {
  it("点击会话模式挂载 rail-mode-body（父级 .sfr-desk、data-guide-open 翻转），切回页签卸载", async () => {
    await setupRail();
    fireEvent.click(screen.getByRole("button", { name: "会话模式" }));
    const body = screen.getByTestId("rail-mode-body");
    expect(body.className).toBe("sfr-mode-body");
    expect(body.parentElement?.classList.contains("sfr-desk")).toBe(true);
    expect(body.getAttribute("data-guide-open")).toBe("false");
    const toggle = body.querySelector(".sfr-mode-guide-toggle") as HTMLButtonElement;
    expect(toggle.textContent).toContain("核验说明");
    fireEvent.click(toggle);
    expect(body.getAttribute("data-guide-open")).toBe("true");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    await screen.findByLabelText("智能体接续");

    fireEvent.click(screen.getByRole("button", { name: /^提示词便签/ }));
    expect(screen.queryByTestId("rail-mode-body")).toBeNull();
    expect(screen.getByLabelText("便签分段")).toBeTruthy();
  });
});

describe("盲审修复 · Medium 1：computeBubbleSafePlacement 纯函数四边夹紧与上方翻转", () => {
  const vp = { width: 900, height: 700 };
  const size = { width: 360, height: 480 };

  it("球在视口最顶（top=0）时翻转到下方且气泡 top >= 8", () => {
    const p = computeBubbleSafePlacement({ left: 200, top: 0, width: 48, height: 48 }, vp, size, 8);
    expect(p.placement).toBe("below");
    expect(p.top).toBeGreaterThanOrEqual(8);
    expect(p.top).toBeGreaterThan(48);
  });

  it("球在最左（left=0）与最右（left=vw-48）时气泡左右边界都夹在视口内", () => {
    const leftP = computeBubbleSafePlacement({ left: 0, top: 300, width: 48, height: 48 }, vp, size, 8);
    expect(leftP.left).toBeGreaterThanOrEqual(8);
    const rightP = computeBubbleSafePlacement({ left: vp.width - 48, top: 300, width: 48, height: 48 }, vp, size, 8);
    expect(rightP.left).toBeGreaterThanOrEqual(8);
    expect(rightP.left + size.width).toBeLessThanOrEqual(vp.width - 8);
  });

  it("默认右下位置保持在球上方且气泡底部不与球重叠，矮视口下也保证 top >= 8", () => {
    const p = computeBubbleSafePlacement({ left: 828, top: 520, width: 48, height: 48 }, vp, size, 8);
    expect(p.placement).toBe("above");
    expect(p.left).toBe(516);
    expect(p.top).toBe(28);
    expect(p.top + size.height).toBeLessThanOrEqual(520);
    const tiny = computeBubbleSafePlacement({ left: 10, top: 5, width: 48, height: 48 }, { width: 320, height: 400 }, size, 8);
    expect(tiny.top).toBeGreaterThanOrEqual(8);
    expect(tiny.left).toBeGreaterThanOrEqual(8);
  });
});

describe("盲审修复 · High 1：生产 registerHomeOverlay(ctx) 不传 options 时默认来源/主页回调真实跳达", () => {
  function makeProductionCtx(bubbleMessages: unknown[]) {
    setOrbVisible(true);
    clearDeepLinkQueue();
    installBaseFetch((url) => {
      if (url.includes("/home/companion-bubble") && !url.includes("send") && !url.includes("settings")) {
        return apiOk({ messages: bubbleMessages, settings: {} });
      }
      return null;
    });
    const layoutSelectPanel = vi.fn();
    const uiWorkspaceOpenSession = vi.fn();
    const registered: Array<{ options: Record<string, unknown>; component: unknown }> = [];
    const slots = {
      inject: vi.fn((_name: string, factory: () => unknown) => {
        factory();
        return () => {};
      }),
      register: vi.fn((options: Record<string, unknown>, component: unknown) => {
        registered.push({ options, component });
        return () => {};
      }),
    };
    const mockCtx = {
      slots,
      sidebarRightTabs: { register: vi.fn(() => () => {}) },
      get: vi.fn((name: string) => {
        if (name === "layout") return { selectPanel: layoutSelectPanel };
        if (name === "uiWorkspace") return { openSession: uiWorkspaceOpenSession };
        return undefined;
      }),
      effect: (fn: () => (() => void) | void) => { fn(); },
    };
    const dispose = registerHomeOverlay(mockCtx as never);
    const orbEntry = registered.find(r => r.options.name === "shell.overlay");
    const sideTabEntry = registered.find(r => r.options.name === "sidebar.right.pane.tab" && r.options.key === "superfish-one-self");
    return {
      dispose, layoutSelectPanel, uiWorkspaceOpenSession,
      OrbOverlay: orbEntry?.component as (() => ReactElement | null) | undefined,
      SideTabBody: sideTabEntry?.component as (() => ReactElement) | undefined,
    };
  }

  it("壳未挂载（DSH 对话页）：无 NavigatorProvider 无 options 点 project 来源 -> selectPanel('superfish') + 深链入队", async () => {
    const { dispose, layoutSelectPanel, uiWorkspaceOpenSession, OrbOverlay } = makeProductionCtx([
      { id: "p-src", role: "assistant", text: "这是项目画册来源回答。", source: { sourceLabel: "画册项目", jumpUrl: "/superfish/v3/projects/yanwen-ep3?workline=poster" } },
    ]);
    try {
      expect(OrbOverlay).toBeTypeOf("function");
      render(createElement(OrbOverlay as () => ReactElement));
      fireEvent.click(screen.getByTestId("companion-orb"));
      await screen.findByText("这是项目画册来源回答。");
      fireEvent.click(screen.getByTestId("companion-source-link"));
      expect(layoutSelectPanel).toHaveBeenCalledWith("superfish");
      expect(peekDeepLinkQueue()).toContainEqual(expect.objectContaining({ type: "project", key: "yanwen-ep3" }));
      expect(uiWorkspaceOpenSession).not.toHaveBeenCalled();
    } finally {
      dispose();
    }
  });

  it("壳已挂载监听场景：project 来源广播被同步消费并 ack 队列 + 主面板切换不重复重放", async () => {
    const { dispose, layoutSelectPanel, OrbOverlay } = makeProductionCtx([
      { id: "p-src2", role: "assistant", text: "壳内来源回答。", source: { sourceLabel: "画册项目", jumpUrl: "/superfish/v3/projects/yanwen-ep3" } },
    ]);
    const received: SfNavTarget[] = [];
    const off = onSfNavigateEvent((target) => {
      if (target.type === "project") {
        received.push(target);
        ackPendingDeepLink(target);
      }
    });
    try {
      render(createElement(OrbOverlay as () => ReactElement));
      fireEvent.click(screen.getByTestId("companion-orb"));
      await screen.findByText("壳内来源回答。");
      fireEvent.click(screen.getByTestId("companion-source-link"));
      expect(received.length).toBe(1);
      expect(received[0]).toMatchObject({ type: "project", key: "yanwen-ep3" });
      expect(peekDeepLinkQueue().filter(t => t.type === "project")).toHaveLength(0);
      expect(layoutSelectPanel).toHaveBeenCalledWith("superfish");
    } finally {
      off();
      dispose();
    }
  });

  it("session 来源直接调宿主 uiWorkspace.openSession；SideTabBody 组装层默认 onOpenHome 按钮出现且真打开", async () => {
    const { dispose, layoutSelectPanel, uiWorkspaceOpenSession, SideTabBody } = makeProductionCtx([
      { id: "s-src", role: "assistant", text: "带会话出处的回答。", source: { sourceLabel: "来源会话", sessionId: "sess-prod-42" } },
    ]);
    try {
      expect(SideTabBody).toBeTypeOf("function");
      render(createElement(SideTabBody as () => ReactElement));
      fireEvent.click(await screen.findByRole("button", { name: "打开她主页" }));
      expect(layoutSelectPanel).toHaveBeenCalledWith("superfish");
      expect(peekDeepLinkQueue()).toContainEqual(expect.objectContaining({ type: "home" }));
      cleanup();

      render(createElement(SideTabBody as () => ReactElement));
      // SelfSideTabView 消息流内同样渲染来源胶囊
      await screen.findByText("带会话出处的回答。");
      fireEvent.click(screen.getByTestId("companion-source-link"));
      expect(uiWorkspaceOpenSession).toHaveBeenCalledWith("sess-prod-42");
    } finally {
      dispose();
    }
  });

  it("纯函数 openCompanionSourceByDefault 外链走 openExternalUrl、url 无 session 不误开主面板", () => {
    const selectMainPanel = vi.fn();
    const openSession = vi.fn();
    const openExternalUrl = vi.fn();
    openCompanionSourceByDefault(
      { jumpUrl: "https://example.test/doc" } as PortableSourceRef,
      { selectMainPanel, openSession },
      { openExternalUrl },
    );
    expect(openExternalUrl).toHaveBeenCalledWith("https://example.test/doc");
    expect(selectMainPanel).not.toHaveBeenCalled();
    expect(openSession).not.toHaveBeenCalled();
  });
});
