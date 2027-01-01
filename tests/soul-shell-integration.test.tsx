// @vitest-environment jsdom
/**
 * Soul shell integration suite — mounts the REAL S1 FieldSpacePage, S2 WorksPage, S3 MemoryWorkspace,
 * S4 LivePartnersPage, S5 SheHomePage and real SettingsPage via FiveShellSettingsPage (no <div> stand-ins).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StageN1Shell } from "../src/client/stage-n1/shell/index.tsx";
import { AppearanceProvider } from "../src/client/stage-n1/shell/Appearance.tsx";
import { FiveShellSettingsPage } from "../src/client/stage-n1/shell/ShellFiveBridge.tsx";
import {
  SF_NAVIGATE_EVENT,
  clearDeepLinkQueue,
  createSuperfishNavigator,
  enqueueDeepLink,
  peekDeepLinkQueue,
  sfNavEventTarget,
  type SfNavTarget,
  type SuperfishNavigator,
} from "../src/client/platform/navigator.ts";
import { NavigatorProvider } from "../src/client/platform/navigator.ts";
import { createObjectNavigator } from "../src/client/navigation/object-navigator.ts";
import { clearSuperfishCache, uiMemory } from "../src/client/cache.ts";
import { FIELD_LAST_SPACE_KEY } from "../src/client/field/types.ts";
import { getUnhandledMockRequests, installSoulShellMockFetch, type SoulShellMockController } from "./soul-shell-mock-fetch";

let ctrl: SoulShellMockController;
const dailyBridgeState: {
  session: { hostSessionId: string; title: string; botId: string } | null;
} = { session: null };

function dailyBridgeJson(data: unknown, status = 200): Response {
  const ok = status >= 200 && status < 300;
  const body = ok
    ? { ok: true, data, error: null, meta: { ts: "2026-12-30T08:00:00.000Z", durationMs: 1 } }
    : data;
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function installDailyBridgeMock(): void {
  const orig = ctrl.fetchMock.getMockImplementation()!;
  dailyBridgeState.session = {
    hostSessionId: "host-flagship-1",
    title: "超级肥鱼日常会话",
    botId: ctrl.sessions[0]?.botId ?? "bot_flagship",
  };
  ctrl.fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const u = new URL(raw, "http://localhost");
    const method = String(init?.method ?? "GET").toUpperCase();
    const path = u.pathname.replace(/^\/superfish\/api/, "");
    if (path === "/avatars/overview" && method === "GET") {
      ctrl.calls.push({ url: raw, path: u.pathname, method, body: undefined });
      return dailyBridgeJson({ enabled: false, endpoints: [], bridges: [], pendingBridges: [], pendingInboxCount: 0 });
    }
    if (path !== "/home/daily-session" && path !== "/home/daily-session/messages"
      && path !== "/home/daily-session/open" && path !== "/home/daily-session/send") {
      return orig(input, init);
    }
    const body = typeof init?.body === "string" && init.body ? JSON.parse(init.body) as Record<string, unknown> : undefined;
    ctrl.calls.push({ url: raw, path: u.pathname, method, body });
    if (method === "GET" && path === "/home/daily-session") {
      return dailyBridgeJson({ session: dailyBridgeState.session });
    }
    if (method === "GET" && path === "/home/daily-session/messages") {
      const sid = u.searchParams.get("sessionId");
      if (!dailyBridgeState.session || dailyBridgeState.session.hostSessionId !== sid) {
        return dailyBridgeJson({ ok: false, data: null, error: { code: "NOT_DAILY", message: "目标不是当前日常会话" } }, 403);
      }
      return dailyBridgeJson({ sessionId: sid, messages: [], lastSeq: -1 });
    }
    if (method === "POST" && path === "/home/daily-session/open") {
      return dailyBridgeJson({
        session: dailyBridgeState.session,
        reused: true,
        created: false,
        requestId: body?.requestId,
      });
    }
    if (method === "POST" && path === "/home/daily-session/send") {
      if (!dailyBridgeState.session || body?.sessionId !== dailyBridgeState.session.hostSessionId) {
        return dailyBridgeJson({ ok: false, data: null, error: { code: "BAD_TARGET", message: "发送目标不是当前日常会话" } }, 403);
      }
      return dailyBridgeJson({ admitted: true, sessionId: body?.sessionId, requestId: body?.requestId, message: "已入队", deduplicated: false });
    }
    return orig(input, init);
  });
}

let scrollIntoViewSpy: ReturnType<typeof vi.spyOn>;
let scrolledElements: Element[];

const TAB_NAME_TO_ID: Record<string, string> = {
  现场: "project", 作品: "works", 记忆: "knowledge", 伙伴: "bot", 超级肥鱼: "evolution", 设置: "settings",
};
const topbar = (): HTMLElement => document.querySelector("header.sf-soul-topbar") as HTMLElement;
// Direct DOM lookup for top-level tabs stays queryable even while a modal SfDialog aria-hides background content.
const topTab = (name: string): HTMLElement => document.getElementById(`sf-soul-tab-${TAB_NAME_TO_ID[name] ?? name}`) as HTMLElement;
const selectedTopTab = (): HTMLElement => topbar().querySelector('[role="tab"][aria-selected="true"]') as HTMLElement;
const panel = (id: string): HTMLElement => document.getElementById(`sf-soul-panel-${id}`) as HTMLElement;
const inPanel = (id: string) => within(panel(id));

const sharedBusNav = createSuperfishNavigator({ surface: "main" });

function mountShell(props: Partial<Parameters<typeof StageN1Shell>[0]> = {}, navInstance?: SuperfishNavigator) {
  const openSession = vi.fn();
  const shell = (
    <StageN1Shell
      openSession={openSession}
      settingsPage={<FiveShellSettingsPage isActive={true} />}
      {...props}
    />
  );
  const view = render(
    <AppearanceProvider mode="light">
      {navInstance ? <NavigatorProvider value={navInstance}>{shell}</NavigatorProvider> : shell}
    </AppearanceProvider>,
  );
  return { ...view, openSession };
}

function emit(target: SfNavTarget): void {
  act(() => {
    sharedBusNav.navigate(target);
  });
}

beforeEach(() => {
  cleanup();
  clearDeepLinkQueue();
  clearSuperfishCache();
  window.history.replaceState(null, "", "/");
  try {
    window.localStorage.clear();
    window.sessionStorage.clear();
    window.localStorage.removeItem(FIELD_LAST_SPACE_KEY);
  } catch { /* ignore storage */ }
  uiMemory.lastSettingsGroup = "executors";
  scrolledElements = [];
  Element.prototype.scrollIntoView = function (this: Element) {
    scrolledElements.push(this);
  };
  scrollIntoViewSpy = vi.spyOn(Element.prototype, "scrollIntoView");
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
  ctrl = installSoulShellMockFetch({ pendingCount: 0 });
  installDailyBridgeMock();
});

afterEach(() => {
  cleanup();
  clearDeepLinkQueue();
  clearSuperfishCache();
  document.body.innerHTML = "";
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  try {
    window.localStorage.clear();
    window.sessionStorage.clear();
  } catch { /* ignore */ }
  window.history.replaceState(null, "", "/");
});

describe("1. 五真页面与设置真实挂载 + 懒挂载/保活草稿不丢", () => {
  it("依次点击六个一级 tab：真实五灵魂组件与设置渲染各自特征结构，未挂旧 KnowledgePage / BotPage / project-follow", async () => {
    const shellSource = readFileSync(join(process.cwd(), "src/client/stage-n1/shell/index.tsx"), "utf8");
    expect(shellSource).toContain('from "../../field/index.ts"');
    expect(shellSource).toContain('from "../../works/index.ts"');
    expect(shellSource).toContain('from "../../components/memory/index.ts"');
    expect(shellSource).toContain('from "../../components/partners/index.ts"');
    expect(shellSource).toContain('from "../../home/index.ts"');
    expect(shellSource).not.toContain('from "../../stage-n1/knowledge/index.tsx"');
    expect(shellSource).not.toContain('from "../../stage-n1/partner-bot/index.tsx"');
    expect(shellSource).not.toContain('from "../../stage-n1/project-follow/index.tsx"');

    mountShell();

    // Lazy mount: only project panel has mounted page content at first (panel shells pre-exist for aria-controls).
    expect(panel("project")).not.toBeNull();
    expect(panel("project").childElementCount).toBeGreaterThan(0);
    expect(panel("works").childElementCount).toBe(0);
    expect(panel("knowledge").childElementCount).toBe(0);
    expect(selectedTopTab().textContent).toBe("现场");

    await inPanel("project").findByRole("tablist", { name: "现场内部视图" }, { timeout: 8000 });
    await inPanel("project").findByText("晨光短片主视觉", {}, { timeout: 8000 });
    expect(inPanel("project").queryByLabelText("项目工具")).toBeNull(); // old ProjectFollowPage nav not present
    expect(inPanel("project").queryByTestId("field-space-error")).toBeNull();
    expect(inPanel("project").queryByText(/现场内容没有读取成功/)).toBeNull();

    fireEvent.click(topTab("作品"));
    expect(topTab("作品").getAttribute("aria-selected")).toBe("true");
    expect(topTab("现场").getAttribute("aria-selected")).toBe("false");
    expect(panel("project").hidden).toBe(true);
    expect(panel("project").style.display).toBe("none");
    expect(panel("works").style.display).toBe("block");
    await inPanel("works").findByRole("heading", { name: "作品库" }, { timeout: 8000 });
    await waitFor(() => expect(inPanel("works").getAllByTestId("sfw-card-title").length).toBeGreaterThan(0), { timeout: 8000 });
    expect(inPanel("works").queryByTestId("sfw-error")).toBeNull();
    expect(inPanel("works").queryByTestId("sfw-refresh-error")).toBeNull();
    expect(inPanel("works").queryByTestId("sfw-partial-error")).toBeNull();

    fireEvent.click(topTab("记忆"));
    await inPanel("knowledge").findByTestId("memory-workspace", {}, { timeout: 8000 });
    await inPanel("knowledge").findByRole("tab", { name: "关系图谱" }, { timeout: 8000 });
    expect(inPanel("knowledge").getByRole("tab", { name: "记忆" })).toBeTruthy();
    expect(inPanel("knowledge").queryByRole("button", { name: "双图谱" })).toBeNull(); // old KnowledgePage feature absent
    // IN-029: 密码与凭证 is the fifth lens of the real memory workspace (restored, never a settings entry).
    expect(inPanel("knowledge").getByRole("tab", { name: "密码与凭证" })).toBeTruthy();
    expect(inPanel("knowledge").queryByTestId("memory-load-error")).toBeNull();

    // Visit graph lens too so /n1/knowledge/graph is exercised under the real MemoryWorkspace.
    fireEvent.click(inPanel("knowledge").getByRole("tab", { name: "关系图谱" }));
    await waitFor(() => expect(inPanel("knowledge").getByTestId("memory-workspace").getAttribute("data-lens")).toBe("graph"), { timeout: 8000 });
    expect(panel("knowledge").querySelector(".mem-cgraph")).not.toBeNull();
    expect(inPanel("knowledge").queryAllByRole("alert")).toHaveLength(0);
    fireEvent.click(inPanel("knowledge").getByRole("tab", { name: "记忆" }));
    await waitFor(() => expect(inPanel("knowledge").getByTestId("memory-workspace").getAttribute("data-lens")).toBe("memory"), { timeout: 8000 });

    fireEvent.click(topTab("伙伴"));
    await inPanel("bot").findByTestId("partners-studio", {}, { timeout: 8000 });
    expect(inPanel("bot").getByRole("tab", { name: "全部伙伴" })).toBeTruthy();
    expect(inPanel("bot").getByRole("tab", { name: "全部职能" })).toBeTruthy();
    expect(inPanel("bot").queryByRole("tab", { name: "职能修订" })).toBeNull();
    await inPanel("bot").findByText("体验设计师", {}, { timeout: 8000 });
    expect(inPanel("bot").queryByTestId("partners-load-error")).toBeNull();
    expect(inPanel("bot").queryByTestId("partners-disconnected")).toBeNull();
    expect(inPanel("bot").getByTestId("partners-studio").querySelectorAll('[role="alert"]')).toHaveLength(0);

    fireEvent.click(topTab("超级肥鱼"));
    await inPanel("evolution").findByTestId("she-home-page", {}, { timeout: 8000 });
    expect(inPanel("evolution").getByTestId("she-home-page").getAttribute("data-she-tab")).toBe("home");
    expect(inPanel("evolution").getByTestId("she-tab-home").getAttribute("aria-selected")).toBe("true");
    expect(inPanel("evolution").getByTestId("she-tab-home").textContent).toContain("日常总控");
    expect(inPanel("evolution").getByTestId("she-tab-growth").textContent).toContain("她的进化");
    expect(inPanel("evolution").getByTestId("she-tab-learning").textContent).toContain("经验学习");
    await inPanel("evolution").findByTestId("she-home-chat-empty", {}, { timeout: 8000 });
    expect(inPanel("evolution").getByTestId("she-home-page").querySelector('[data-testid="she-home-pending"]')).toBeNull();
    expect(inPanel("evolution").getByTestId("she-home-page").querySelectorAll('[role="alert"]')).toHaveLength(0);

    fireEvent.click(inPanel("evolution").getByTestId("she-tab-growth"));
    await waitFor(() => expect(inPanel("evolution").getByTestId("she-home-page").getAttribute("data-she-tab")).toBe("evolution"), { timeout: 8000 });
    await inPanel("evolution").findByTestId("m6x-triage-desk", {}, { timeout: 8000 });
    expect(inPanel("evolution").queryByTestId("sf-growth-home")).toBeNull();
    expect(inPanel("evolution").getByTestId("she-home-page").querySelectorAll('[role="alert"]')).toHaveLength(0);

    fireEvent.click(inPanel("evolution").getByTestId("she-tab-learning"));
    await waitFor(() => expect(inPanel("evolution").getByTestId("she-home-page").getAttribute("data-she-tab")).toBe("learning"), { timeout: 8000 });
    await inPanel("evolution").findByTestId("she-learning-home", {}, { timeout: 8000 });
    expect(inPanel("evolution").getByTestId("she-learning-home").getAttribute("data-learning-view")).toBe("batches");
    expect(inPanel("evolution").getByTestId("sf-growth-tab-batches").getAttribute("aria-selected")).toBe("true");

    fireEvent.click(inPanel("evolution").getByTestId("she-tab-home"));
    await waitFor(() => expect(inPanel("evolution").getByTestId("she-home-page").getAttribute("data-she-tab")).toBe("home"), { timeout: 8000 });

    fireEvent.click(topTab("设置"));
    await inPanel("settings").findByRole("navigation", { name: "设置分组" }, { timeout: 8000 });
    expect(inPanel("settings").getByLabelText("查找设置")).toBeTruthy();

    // Core first-screen endpoints must all have been explicitly requested and fixture-backed (not fallback {}).
    const getPaths = ctrl.calls.filter((c) => c.method === "GET").map((c) => c.path);
    for (const required of [
      "/superfish/api/n1/projects",
      "/superfish/api/projects",
      "/superfish/api/memories",
      "/superfish/api/bots",
      "/superfish/api/evolution/inbox",
      "/superfish/api/home/daily-session",
      "/superfish/api/settings/overview",
      "/superfish/api/n1/knowledge/graph",
    ]) {
      expect(getPaths, `core GET ${required} requested`).toContain(required);
    }
    const unhandled = getUnhandledMockRequests();
    expect(unhandled, `unmatched fallback requests: ${JSON.stringify(unhandled)}`).toEqual([]);
  }, 40000);

  it("保活：真实输入框未提交草稿切走再切回原样保留，非激活面板 display:none 但 DOM 不卸载", async () => {
    mountShell();
    fireEvent.click(topTab("超级肥鱼"));
    const chatArea = (await inPanel("evolution").findByTestId("she-home-chat-input", {}, { timeout: 8000 })) as HTMLTextAreaElement;
    fireEvent.change(chatArea, { target: { value: "保活草稿：想让开场留白再干净一点" } });
    expect(chatArea.value).toBe("保活草稿：想让开场留白再干净一点");

    fireEvent.click(topTab("记忆"));
    await inPanel("knowledge").findByTestId("memory-workspace", {}, { timeout: 8000 });
    // evolution panel kept in DOM with display:none, textarea still mounted with same value
    expect(panel("evolution").style.display).toBe("none");
    expect(panel("evolution").hidden).toBe(true);
    const stillMountedArea = panel("evolution").querySelector('[data-testid="she-home-chat-input"]') as HTMLTextAreaElement;
    expect(stillMountedArea).toBe(chatArea);
    expect(stillMountedArea.value).toBe("保活草稿：想让开场留白再干净一点");

    const memSearch = (await inPanel("knowledge").findByTestId("memory-search-input", {}, { timeout: 8000 })) as HTMLInputElement;
    fireEvent.change(memSearch, { target: { value: "海雾蓝" } });
    expect(memSearch.value).toBe("海雾蓝");

    fireEvent.click(topTab("作品"));
    await inPanel("works").findByRole("heading", { name: "作品库" }, { timeout: 8000 });
    expect(panel("knowledge").style.display).toBe("none");
    expect((panel("knowledge").querySelector('[data-testid="memory-search-input"]') as HTMLInputElement).value).toBe("海雾蓝");

    fireEvent.click(topTab("记忆"));
    expect((inPanel("knowledge").getByTestId("memory-search-input") as HTMLInputElement).value).toBe("海雾蓝");
    fireEvent.click(topTab("超级肥鱼"));
    const backArea = inPanel("evolution").getByTestId("she-home-chat-input") as HTMLTextAreaElement;
    expect(backArea).toBe(chatArea);
    expect(backArea.value).toBe("保活草稿：想让开场留白再干净一点");
  }, 40000);
});

describe("2. 顶栏 ARIA、键盘循环、暖金印记与样式红线", () => {
  it("单逻辑 tablist + aria-owns 结构、actions 精确顺序、小鲸鱼标与字号/颜色令牌底线", () => {
    mountShell();
    const header = topbar();
    const tablist = header.querySelector<HTMLElement>('[role="tablist"][aria-label="主导航"]')!;
    expect(tablist).not.toBeNull();
    expect(tablist.classList.contains("n1-shell-tabs")).toBe(true);
    expect(tablist.getAttribute("aria-owns")).toBe(
      "sf-soul-tab-project sf-soul-tab-works sf-soul-tab-knowledge sf-soul-tab-bot sf-soul-tab-evolution sf-soul-tab-settings",
    );
    // The evolution tab lives in a role="presentation" slot so its corner badge is an
    // anchored sibling button, not a nested button and not a sixth tab.
    const directChildren = Array.from(tablist.children) as HTMLElement[];
    expect(directChildren).toHaveLength(5);
    expect(directChildren.map((el) => el.getAttribute("role"))).toEqual(["tab", "tab", "tab", "tab", "presentation"]);
    const tabsInTablist = within(tablist).getAllByRole("tab");
    expect(tabsInTablist.map((el) => el.textContent)).toEqual(["现场", "作品", "记忆", "伙伴", "超级肥鱼"]);
    expect(tabsInTablist.map((el) => el.id)).toEqual([
      "sf-soul-tab-project", "sf-soul-tab-works", "sf-soul-tab-knowledge", "sf-soul-tab-bot", "sf-soul-tab-evolution",
    ]);
    expect(tabsInTablist[4]!.parentElement?.getAttribute("role")).toBe("presentation");
    expect(tabsInTablist[4]!.parentElement?.getAttribute("data-soul-tab-slot")).toBe("evolution");

    const actions = header.querySelector<HTMLElement>(".sf-soul-topbar-actions")!;
    expect(actions).not.toBeNull();
    const searchBtn = within(actions).getByRole("button", { name: "全局搜索" });
    const guideBtn = within(actions).getByTestId("onboarding-guide-trigger");
    const starEl = actions.querySelector(".sf-star-entry") as HTMLElement;
    const settingsTab = within(actions).getByRole("tab", { name: "设置" });
    expect(starEl).not.toBeNull();
    expect(searchBtn.compareDocumentPosition(guideBtn) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    expect(guideBtn.compareDocumentPosition(starEl) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    expect(starEl.compareDocumentPosition(settingsTab) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    expect(actions.lastElementChild).toBe(settingsTab);
    expect(settingsTab.id).toBe("sf-soul-tab-settings");

    // Only one logo mark, small 24px svg, no large SuperFish wordmark text inside header.
    expect(header.textContent).not.toContain("SuperFish");
    const brandMark = header.querySelector("svg.sf-orca-logo") as SVGElement;
    expect(brandMark).not.toBeNull();
    expect(brandMark.getAttribute("width")).toBe("24");

    // Closed-loop aria-controls / aria-labelledby for all 6 tabs (including hidden panels via document.getElementById).
    const allSix = Array.from(header.querySelectorAll<HTMLElement>('[role="tab"]'));
    expect(allSix.map((el) => el.id)).toEqual([
      "sf-soul-tab-project", "sf-soul-tab-works", "sf-soul-tab-knowledge",
      "sf-soul-tab-bot", "sf-soul-tab-evolution", "sf-soul-tab-settings",
    ]);
    for (const tab of allSix) {
      const panelId = tab.getAttribute("aria-controls")!;
      const pEl = document.getElementById(panelId);
      expect(pEl, `panel ${panelId} mounted`).not.toBeNull();
      expect(pEl!.getAttribute("aria-labelledby")).toBe(tab.id);
      expect(tab.tabIndex).toBe(tab.getAttribute("aria-selected") === "true" ? 0 : -1);
    }

    // shellStyles static discipline: font-size >=15px, no forbidden mix function, no !important.
    const stylesSource = readFileSync(join(process.cwd(), "src/client/stage-n1/shell/shellStyles.ts"), "utf8");
    expect(stylesSource).not.toContain("color-mix(");
    expect(stylesSource).not.toContain("!important");
    for (const m of stylesSource.matchAll(/font-size\s*:\s*([0-9.]+)px/g)) {
      expect(Number(m[1])).toBeGreaterThanOrEqual(15);
    }
    expect(stylesSource).toContain("height: 56px");
    expect(stylesSource).toContain("var(--sf-accent)");
    expect(stylesSource).toContain("var(--sf-font-body, 15px)");
    expect(stylesSource).toContain("var(--sf-font-meta, 15px)");
    expect(stylesSource).not.toContain("#0B63F6");
  });

  it("6 个 tab 共享键盘处理：ArrowRight/ArrowLeft/Home/End 跨超级肥鱼↔设置循环移动焦点并选中", async () => {
    mountShell();
    await inPanel("project").findByRole("tablist", { name: "现场内部视图" }, { timeout: 8000 });
    const settingsTab = topTab("设置");
    const evoTab = topTab("超级肥鱼");
    const projTab = topTab("现场");

    (evoTab as HTMLButtonElement).focus();
    fireEvent.keyDown(evoTab, { key: "ArrowRight" });
    expect(document.activeElement).toBe(settingsTab);
    expect(settingsTab.getAttribute("aria-selected")).toBe("true");
    expect(panel("settings").style.display).toBe("block");

    fireEvent.keyDown(settingsTab, { key: "ArrowRight" });
    expect(document.activeElement).toBe(projTab);
    expect(projTab.getAttribute("aria-selected")).toBe("true");

    fireEvent.keyDown(projTab, { key: "ArrowLeft" });
    expect(document.activeElement).toBe(settingsTab);
    expect(settingsTab.getAttribute("aria-selected")).toBe("true");

    fireEvent.keyDown(settingsTab, { key: "ArrowLeft" });
    expect(document.activeElement).toBe(evoTab);
    expect(evoTab.getAttribute("aria-selected")).toBe("true");

    fireEvent.keyDown(evoTab, { key: "Home" });
    expect(document.activeElement).toBe(projTab);
    expect(projTab.getAttribute("aria-selected")).toBe("true");

    fireEvent.keyDown(projTab, { key: "End" });
    expect(document.activeElement).toBe(settingsTab);
    expect(settingsTab.getAttribute("aria-selected")).toBe("true");
  });

  it("角标：真实待回应=ready+高风险审批；0 不渲染；锚在超级肥鱼 slot 右上且不嵌在 tab 按钮里，点击落经验分诊同一队列", async () => {
    ctrl.s3.ready = [];
    ctrl.s3.brewing = [];
    const zero = mountShell();
    await inPanel("project").findByRole("tablist", { name: "现场内部视图" }, { timeout: 8000 });
    expect(zero.queryByTestId("sf-soul-evolution-badge")).toBeNull();
    zero.unmount();
    cleanup();
    clearSuperfishCache();

    // Old wide count 1697 must not matter: the real inbox has 3 ready proposals (prop-1..).
    ctrl = installSoulShellMockFetch({ pendingCount: 1697 });
    mountShell();
    const badge = await screen.findByRole("button", { name: "她的进化，3 条待回应" }, { timeout: 8000 });
    expect(badge.textContent).toBe("3");
    expect(badge.parentElement?.closest("button")).toBeNull(); // never nested inside tab button
    expect(badge.parentElement?.getAttribute("role")).toBe("presentation");
    expect(topTab("超级肥鱼").textContent).toBe("超级肥鱼"); // tab keeps its plain accessible name
    expect(within(topbar().querySelector('[role="tablist"]')!).getAllByRole("tab")).toHaveLength(5);
    fireEvent.click(badge);
    await waitFor(() => expect(selectedTopTab().textContent).toBe("超级肥鱼"));
    await waitFor(() => expect(inPanel("evolution").getByTestId("she-home-page").getAttribute("data-she-tab")).toBe("evolution"), { timeout: 8000 });
    const desk = await inPanel("evolution").findByTestId("m6x-triage-desk", {}, { timeout: 8000 });
    await waitFor(() => {
      const rows = desk.querySelectorAll(".ev-row-item");
      expect(rows).toHaveLength(3);
      expect(Array.from(rows).some((row) => row.textContent?.includes("清晨画面的留白上限与底色"))).toBe(true);
    }, { timeout: 8000 });
    await waitFor(() => expect(desk.querySelectorAll('.ev-row-item[aria-current="true"]')).toHaveLength(1), { timeout: 8000 });
    expect(inPanel("evolution").queryByTestId("sf-growth-nav-note")).toBeNull();
    expect(peekDeepLinkQueue()).toHaveLength(0);
  }, 40000);

  it("角标排除暂缓项；仅高风险审批时显示真实数并落同一队列，不报未找到", async () => {
    ctrl.pendingCount = 1697;
    // ready empty + only brewing must NOT light the badge; one high-risk approval must.
    const origFetch = ctrl.fetchMock.getMockImplementation()!;
    ctrl.fetchMock.mockImplementation(async (input, init) => {
      const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (String(init?.method ?? "GET").toUpperCase() === "GET" && raw.includes("/evolution/inbox")) {
        return new Response(JSON.stringify({
          ok: true,
          data: {
            ready: [],
            brewing: [{ proposalId: "prop-b1", title: "暂缓提案", kind: "lesson" }],
            highRiskApprovals: [{
              approvalId: "apr-1",
              subjectKind: "tool",
              subjectId: "tool-1",
              headline: "对外发送前三思",
              requestedBy: "worker:claude",
              requestedAt: "2026-12-30T08:00:00.000Z",
              note: "需要人工确认后才会执行。",
            }],
            metrics: { readyCount: 0, brewingCount: 1 },
          },
          error: null,
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return origFetch(input, init);
    });

    mountShell();
    const badge = await screen.findByRole("button", { name: "她的进化，1 条待回应" }, { timeout: 8000 });
    expect(badge.textContent).toBe("1");
    fireEvent.click(badge);
    await waitFor(() => expect(inPanel("evolution").getByTestId("she-home-page").getAttribute("data-she-tab")).toBe("evolution"), { timeout: 8000 });
    const desk = await inPanel("evolution").findByTestId("m6x-triage-desk", {}, { timeout: 8000 });
    await waitFor(() => {
      const rows = desk.querySelectorAll(".ev-row-item");
      expect(rows).toHaveLength(1);
      expect(rows[0]!.textContent).toContain("对外发送前三思");
    }, { timeout: 8000 });
    await waitFor(() => expect(within(desk).getByRole("button", { name: "批准放行" })).toBeTruthy(), { timeout: 8000 });
    expect(screen.queryByText("未能找到对应进化/记忆提案：可能已处理或已撤回")).toBeNull();
    expect(peekDeepLinkQueue()).toHaveLength(0);
  }, 40000);
});

describe("3. 全 13 个 SfNavTarget 深链集成测试（真实页面落点 + ack + seq 防重放）", () => {
  it("home（默认/chat/projects）与 project（materials/goal/settings/results 及空 key 分支）落点与 ack", async () => {
    mountShell();
    await inPanel("project").findByRole("tablist", { name: "现场内部视图" }, { timeout: 8000 });

    emit({ type: "project", key: "p-a", view: "materials" });
    await waitFor(() => expect(topTab("现场").getAttribute("aria-selected")).toBe("true"));
    await waitFor(() => expect(panel("project").querySelector('[data-testid="sf-field-root"]')?.getAttribute("data-scene-tab")).toBe("files"), { timeout: 8000 });
    expect(inPanel("project").getByRole("tab", { name: /项目资料/ }).getAttribute("aria-selected")).toBe("true");
    expect(peekDeepLinkQueue()).toHaveLength(0);

    scrolledElements.length = 0;
    emit({ type: "project", key: "p-a", view: "goal" });
    await waitFor(() => expect(panel("project").querySelector('[data-testid="sf-field-root"]')?.getAttribute("data-scene-tab")).toBe("settings"), { timeout: 8000 });
    await waitFor(() => expect(scrolledElements.some((el) => el.id === "field-settings-goal")).toBe(true), { timeout: 8000 });
    expect(inPanel("project").getByLabelText("目标文档")).toBeTruthy();
    expect(peekDeepLinkQueue()).toHaveLength(0);

    emit({ type: "project", key: "ka", view: "settings" });
    await waitFor(() => expect(scrolledElements.some((el) => el.id === "field-settings-params")).toBe(true), { timeout: 8000 });

    // Special key="" + botId: stays in current space and opens sessions anchor with bot prefill.
    emit({ type: "project", key: "", view: "sessions", botId: "bot-pm-a" });
    await waitFor(() => expect(scrolledElements.some((el) => el.id === "field-settings-sessions")).toBe(true), { timeout: 8000 });
    expect(inPanel("project").getByLabelText("会话归属")).toBeTruthy();
    expect(peekDeepLinkQueue()).toHaveLength(0);

    // Degenerate key="" without botId: acked cleanly with non-blocking notice, no poison pill.
    emit({ type: "project", key: "   ", view: "goal" });
    await screen.findByText("请先选择要打开的项目", {}, { timeout: 8000 });
    expect(peekDeepLinkQueue()).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "关闭导航提示" }));
    await waitFor(() => expect(screen.queryByText("请先选择要打开的项目")).toBeNull());

    // home default & focus=chat → 超级肥鱼 一级页下的「日常总控」子页
    emit({ type: "home" });
    await waitFor(() => expect(selectedTopTab().textContent).toBe("超级肥鱼"));
    await waitFor(() => expect(inPanel("evolution").getByTestId("she-home-page").getAttribute("data-she-tab")).toBe("home"), { timeout: 8000 });
    expect(peekDeepLinkQueue()).toHaveLength(0);

    emit({ type: "home", focus: "chat" });
    await waitFor(() => expect(inPanel("evolution").getByTestId("she-home-page").getAttribute("data-she-tab")).toBe("home"), { timeout: 8000 });
    await waitFor(() => expect(document.activeElement).toBe(inPanel("evolution").getByTestId("she-home-chat-input")), { timeout: 8000 });
    expect(peekDeepLinkQueue()).toHaveLength(0);

    // 旧 home(focus=inbox) 因日常去审批改落「她的进化」默认队列，且不报未找到、不弹提示
    emit({ type: "home", focus: "inbox" });
    await waitFor(() => expect(inPanel("evolution").getByTestId("she-home-page").getAttribute("data-she-tab")).toBe("evolution"), { timeout: 8000 });
    expect(inPanel("evolution").getByTestId("she-tab-growth").getAttribute("aria-selected")).toBe("true");
    expect(inPanel("evolution").queryByTestId("sf-growth-nav-note")).toBeNull();
    expect(screen.queryByRole("button", { name: "关闭导航提示" })).toBeNull();
    expect(peekDeepLinkQueue()).toHaveLength(0);

    emit({ type: "home", focus: "projects" });
    await waitFor(() => expect(selectedTopTab().textContent).toBe("现场"));
    expect(panel("project").querySelector('[data-testid="sf-field-root"]')?.getAttribute("data-space")).toBe("p-a");
    expect(screen.queryByText("请先选择要打开的项目")).toBeNull(); // no empty-key fieldNav issued
    expect(inPanel("project").queryByTestId("field-notice")).toBeNull(); // no S1 missing-space error notice
    expect(peekDeepLinkQueue()).toHaveLength(0);
  }, 40000);

  it("artifact 直落作品库；delivery 按契约 17 §4.3 落现场正在推进并透传 projectKey/krId/workId；找不到诚实提示且 ack", async () => {
    mountShell();
    await inPanel("project").findByRole("tablist", { name: "现场内部视图" }, { timeout: 8000 });

    emit({ type: "artifact", artifactId: "out-a1", versionId: "d-a2" });
    await waitFor(() => expect(topTab("作品").getAttribute("aria-selected")).toBe("true"));
    await inPanel("works").findByText("返回作品库", {}, { timeout: 8000 });
    expect(peekDeepLinkQueue()).toHaveLength(0);

    // Contract 17 §4.3 L153 delivery → project 现场「正在推进」+ key=projectKey, view=results, krId, workId=deliveryId.
    emit({ type: "delivery", projectKey: "ka", krId: "kr-a1", deliveryId: "d-a1" });
    await waitFor(() => expect(topTab("现场").getAttribute("aria-selected")).toBe("true"));
    const fieldRoot = panel("project").querySelector('[data-testid="sf-field-root"]') as HTMLElement;
    expect(document.querySelector(".n1-shell")?.getAttribute("data-page")).toBe("project");
    await waitFor(() => expect(fieldRoot.getAttribute("data-scene-tab")).toBe("active"), { timeout: 8000 });
    expect(inPanel("project").getByRole("tab", { name: "正在推进" }).getAttribute("aria-selected")).toBe("true");
    await waitFor(() => expect(document.querySelector('[data-version-id="d-a1"][aria-pressed="true"]')).not.toBeNull(), { timeout: 8000 });
    expect(document.querySelector('[data-version-id="d-a2"][aria-pressed="true"]')).toBeNull();
    expect(inPanel("project").queryByTestId("field-target-blocked")).toBeNull();
    expect(peekDeepLinkQueue()).toHaveLength(0);

    // delivery without deliveryId (projectKey + krId) → project 现场并按 krId 聚焦，不伪造 workId。
    emit({ type: "delivery", projectKey: "ka", krId: "kr-a1" });
    await waitFor(() => expect(fieldRoot.getAttribute("data-scene-tab")).toBe("active"), { timeout: 8000 });
    expect(topTab("现场").getAttribute("aria-selected")).toBe("true");
    expect(peekDeepLinkQueue()).toHaveLength(0);

    // Real object-navigator delivery ref ({kind:'delivery', id, projectId, krId}) also lands on project and selects version.
    const objNav = createObjectNavigator({ navigator: sharedBusNav });
    let opened = false;
    await act(async () => {
      opened = await objNav.openObject({ kind: "delivery", id: "d-a2", projectId: "ka", krId: "kr-a1" });
    });
    expect(opened).toBe(true);
    await waitFor(() => expect(fieldRoot.getAttribute("data-scene-tab")).toBe("active"), { timeout: 8000 });
    await waitFor(() => expect(document.querySelector('[data-version-id="d-a2"][aria-pressed="true"]')).not.toBeNull(), { timeout: 8000 });
    expect(topTab("现场").getAttribute("aria-selected")).toBe("true");
    expect(peekDeepLinkQueue()).toHaveLength(0);

    // Unknown workId on project delivery → S1 blocked prompt card instead of falling back to another outcome.
    emit({ type: "delivery", projectKey: "ka", krId: "kr-a1", deliveryId: "work_not_in_space" });
    await inPanel("project").findByTestId("field-target-blocked", {}, { timeout: 8000 });
    await waitFor(() => expect(inPanel("project").getByTestId("field-target-blocked").textContent).toContain("没有找到指定的作品或版本"), { timeout: 8000 });
    expect(peekDeepLinkQueue()).toHaveLength(0);
    fireEvent.click(inPanel("project").getByRole("button", { name: "回到本现场默认作品" }));
    await waitFor(() => expect(inPanel("project").queryByTestId("field-target-blocked")).toBeNull(), { timeout: 8000 });

    // artifactId unknown on works → WorksPage honest notice.

    // Unknown artifactId: WorksPage shows its honest non-blocking notice, no fake dialog, queue cleared.
    emit({ type: "artifact", artifactId: "art_missing_xyz" });
    await inPanel("works").findByText("未找到该作品，可能不在当前筛选范围", {}, { timeout: 8000 });
    expect(peekDeepLinkQueue()).toHaveLength(0);

    // Blank artifactId: shell alert, stays on works, queue acked.
    emit({ type: "artifact", artifactId: "   " });
    await screen.findByText("未能打开对应交付物：交付物标识为空", {}, { timeout: 8000 });
    expect(selectedTopTab().textContent).toBe("作品");
    expect(peekDeepLinkQueue()).toHaveLength(0);
  }, 40000);

  it("连续两次深链后用户手动切走/改子签不被旧 navState 弹回；同引用事件 WeakSet 防重；队列精确 ack 不误删", async () => {
    // Track seq numbers passed to a custom settings probe component for WeakSet check.
    const seenSeqs: number[] = [];
    function ProbeSettings(p: { navSeq?: number }) {
      if (typeof p.navSeq === "number") seenSeqs.push(p.navSeq);
      return <div data-testid="probe-settings">seq:{p.navSeq ?? ""}</div>;
    }
    mountShell({ settingsPage: <ProbeSettings /> });

    emit({ type: "project", key: "p-a", view: "materials" });
    emit({ type: "project", key: "p-a", view: "goal" });
    await waitFor(() => expect(panel("project").querySelector('[data-testid="sf-field-root"]')?.getAttribute("data-scene-tab")).toBe("settings"), { timeout: 8000 });

    // User manually switches inner lens to 正在推进 then top-level to 记忆 → never dragged back.
    fireEvent.click(inPanel("project").getByRole("tab", { name: /正在推进/ }));
    await waitFor(() => expect(panel("project").querySelector('[data-testid="sf-field-root"]')?.getAttribute("data-scene-tab")).toBe("active"));
    fireEvent.click(topTab("记忆"));
    await waitFor(() => expect(topTab("记忆").getAttribute("aria-selected")).toBe("true"));
    await new Promise((r) => setTimeout(r, 120));
    expect(topTab("记忆").getAttribute("aria-selected")).toBe("true");
    expect(panel("project").querySelector('[data-testid="sf-field-root"]')?.getAttribute("data-scene-tab")).toBe("active");

    // Same reference object dispatched twice synchronously → WeakSet dedups → only ONE seq emitted.
    seenSeqs.length = 0;
    const sameObj: SfNavTarget = { type: "settings", section: "prefs" };
    act(() => {
      sfNavEventTarget.dispatchEvent(new CustomEvent(SF_NAVIGATE_EVENT, { detail: sameObj }));
      sfNavEventTarget.dispatchEvent(new CustomEvent(SF_NAVIGATE_EVENT, { detail: sameObj }));
    });
    await waitFor(() => expect(seenSeqs.length).toBeGreaterThanOrEqual(1));
    const firstSeq = seenSeqs[0]!;
    expect(Array.from(new Set(seenSeqs))).toEqual([firstSeq]);

    // New reference with same fields is a new intent → new higher seq.
    act(() => {
      sfNavEventTarget.dispatchEvent(new CustomEvent(SF_NAVIGATE_EVENT, { detail: { type: "settings", section: "prefs" } }));
    });
    await waitFor(() => expect(Array.from(new Set(seenSeqs)).length).toBe(2));
    expect(Math.max(...seenSeqs)).toBeGreaterThan(firstSeq);

    // Stable SfNavTarget object passed to navigate() twice sequentially (fresh queue item each time):
    // BOTH navigations must be applied with increasing seq AND both queue items acked (queue stays empty).
    const stableTarget: SfNavTarget = { type: "settings", section: "prefs" };
    const countBeforeStable = seenSeqs.length;
    act(() => { sharedBusNav.navigate(stableTarget); });
    await waitFor(() => expect(seenSeqs.length).toBe(countBeforeStable + 1));
    const seqFromFirstStable = seenSeqs[seenSeqs.length - 1]!;
    expect(peekDeepLinkQueue()).toHaveLength(0);

    act(() => { sharedBusNav.navigate(stableTarget); });
    await waitFor(() => expect(seenSeqs.length).toBe(countBeforeStable + 2));
    expect(seenSeqs[seenSeqs.length - 1]!).toBeGreaterThan(seqFromFirstStable);
    expect(peekDeepLinkQueue()).toHaveLength(0);

    // Exact queue item removal: queue has A (different key, same type) and B; event carries a CLONE of B.
    clearDeepLinkQueue();
    const itemA: SfNavTarget = { type: "project", key: "item_A_unique", view: "goal" };
    const itemB: SfNavTarget = { type: "project", key: "item_B_unique", view: "materials" };
    enqueueDeepLink(itemA);
    enqueueDeepLink(itemB);
    act(() => {
      sfNavEventTarget.dispatchEvent(new CustomEvent(SF_NAVIGATE_EVENT, { detail: { ...itemB } }));
    });
    // B removed by exact queue-item reference q[i]; A (not the one handled by this event) still in queue unharmed.
    const q = peekDeepLinkQueue();
    expect(q).toHaveLength(1);
    expect(q[0]).toBe(itemA);
    clearDeepLinkQueue();
  }, 40000);

  it("挂载前已入队深链：先订阅再排空一次并精确 ack，卸载重挂不重放", async () => {
    enqueueDeepLink({ type: "project", key: "p-a", view: "materials" });
    const first = mountShell();
    await waitFor(() => expect(panel("project").querySelector('[data-testid="sf-field-root"]')?.getAttribute("data-scene-tab")).toBe("files"), { timeout: 8000 });
    expect(peekDeepLinkQueue()).toHaveLength(0);
    first.unmount();
    cleanup();
    clearSuperfishCache();

    const second = mountShell();
    await inPanel("project").findByRole("tablist", { name: "现场内部视图" }, { timeout: 8000 });
    await waitFor(() => expect(panel("project").querySelector('[data-testid="sf-field-root"]')).not.toBeNull(), { timeout: 8000 });
    await new Promise((r) => setTimeout(r, 80));
    expect(panel("project").querySelector('[data-testid="sf-field-root"]')?.getAttribute("data-scene-tab")).toBe("active");
    expect(peekDeepLinkQueue()).toHaveLength(0);
  }, 40000);

  it("vault-doc / memory / library-shelf：记忆镜头落点、memory 不带 query 直达条目、library-shelf 按 query 过滤", async () => {
    mountShell();
    await inPanel("project").findByRole("tablist", { name: "现场内部视图" }, { timeout: 8000 });

    emit({ type: "vault-doc", docId: "doc-tiaose" });
    await waitFor(() => expect(topTab("记忆").getAttribute("aria-selected")).toBe("true"));
    await waitFor(() => expect(inPanel("knowledge").getByTestId("memory-workspace").getAttribute("data-lens")).toBe("knowledge"), { timeout: 8000 });
    const docHeading = await inPanel("knowledge").findByTestId("kb-doc-title", {}, { timeout: 8000 });
    expect(docHeading.textContent).toContain("调色手记");
    expect(peekDeepLinkQueue()).toHaveLength(0);

    emit({ type: "memory", entryId: "m1" });
    await waitFor(() => expect(inPanel("knowledge").getByTestId("memory-workspace").getAttribute("data-lens")).toBe("memory"), { timeout: 8000 });
    await waitFor(() => expect(inPanel("knowledge").getAllByText("封面的冷暖落点").length).toBeGreaterThan(0), { timeout: 8000 });
    // Crucial: search filter input is empty (no `query` key in MemoryNavTarget).
    expect((inPanel("knowledge").getByTestId("memory-search-input") as HTMLInputElement).value).toBe("");
    expect(peekDeepLinkQueue()).toHaveLength(0);

    emit({ type: "library-shelf", segment: "memories", q: "冷暖" });
    await waitFor(() => expect((inPanel("knowledge").getByTestId("memory-search-input") as HTMLInputElement).value).toBe("冷暖"), { timeout: 8000 });
    expect(inPanel("knowledge").getByTestId("memory-workspace").getAttribute("data-lens")).toBe("memory");

    emit({ type: "library-shelf", segment: "docs", q: "调色" });
    await waitFor(() => expect(inPanel("knowledge").getByTestId("memory-workspace").getAttribute("data-lens")).toBe("knowledge"), { timeout: 8000 });
    expect(peekDeepLinkQueue()).toHaveLength(0);

    // Missing memory entryId → honest non-blocking message, queue still acked 0.
    emit({ type: "memory", entryId: "m_not_exist_999" });
    await inPanel("knowledge").findByText(/未找到这条记忆/, {}, { timeout: 8000 });
    expect(peekDeepLinkQueue()).toHaveLength(0);
  }, 40000);

  it("bot：非空 botId 打开伙伴详情浮窗并按 tab 落对应能力镜头；空 botId 只切一级 bot 不下发 partnersNav 且 ack", async () => {
    mountShell();
    await inPanel("project").findByRole("tablist", { name: "现场内部视图" }, { timeout: 8000 });
    const dlg = (): HTMLElement => document.querySelector('[data-testid="partner-detail-dialog"]') as HTMLElement;

    const studio = (): HTMLElement => inPanel("bot").getByTestId("partners-studio");
    emit({ type: "bot", botId: "bot_designer", tab: "functions" });
    await waitFor(() => expect(topTab("伙伴").getAttribute("aria-selected")).toBe("true"));
    await waitFor(() => expect(studio().getAttribute("data-sfp-detail-open")).toBe("true"), { timeout: 8000 });
    expect(studio().getAttribute("data-sfp-lens")).toBe("all");
    await waitFor(() => expect(within(dlg()).getByTestId("detail-tab-functions").getAttribute("aria-selected")).toBe("true"), { timeout: 8000 });
    expect(dlg().querySelector(".sfp-banner-name")?.textContent).toContain("体验设计师");
    expect(peekDeepLinkQueue()).toHaveLength(0);

    emit({ type: "bot", botId: "bot_designer", tab: "permissions" });
    await waitFor(() => expect(within(dlg()).getByTestId("detail-tab-perm").getAttribute("aria-selected")).toBe("true"), { timeout: 8000 });

    emit({ type: "bot", botId: "bot_designer", tab: "overview" });
    await waitFor(() => expect(within(dlg()).getByTestId("detail-tab-memory").getAttribute("aria-selected")).toBe("true"), { timeout: 8000 });

    emit({ type: "bot", botId: "bot_designer", tab: "sessions" });
    await waitFor(() => expect(within(dlg()).getByTestId("detail-tab-functions")?.getAttribute("aria-selected")).toBe("true"), { timeout: 8000 });
    const receipts = await screen.findByTestId("partner-receipts-dialog", {}, { timeout: 8000 });
    fireEvent.click(within(receipts).getByRole("button", { name: "关闭" }));
    await waitFor(() => expect(screen.queryByTestId("partner-receipts-dialog")).toBeNull(), { timeout: 8000 });
    expect(peekDeepLinkQueue()).toHaveLength(0);

    emit({ type: "bot", botId: "   ", tab: "overview" });
    expect(topTab("伙伴").getAttribute("aria-selected")).toBe("true");
    expect(inPanel("bot").queryByTestId("nav-notice")).toBeNull();
    expect(peekDeepLinkQueue()).toHaveLength(0);

    fireEvent.click(topTab("作品"));
    await waitFor(() => expect(document.querySelector('[data-testid="partner-detail-dialog"]')).toBeNull(), { timeout: 8000 });
    emit({ type: "bot", botId: "", tab: "overview" });
    await waitFor(() => expect(topTab("伙伴").getAttribute("aria-selected")).toBe("true"));
    expect(studio().getAttribute("data-sfp-detail-open")).toBe("false");
    expect(inPanel("bot").queryByTestId("nav-notice")).toBeNull();
    expect(peekDeepLinkQueue()).toHaveLength(0);
  }, 40000);

  it("proposal：真实命中回调 (seq,true) 并选中对应提案行；未找到回调 (seq,false) 且壳层非阻断 alert 可关；proposalId:'' 落默认队列不误报", async () => {
    const results: Array<[number, boolean]> = [];
    mountShell({ onProposalNavResult: (seq, found) => { results.push([seq, found]); } });
    await inPanel("project").findByRole("tablist", { name: "现场内部视图" }, { timeout: 8000 });

    emit({ type: "proposal", proposalId: "prop-1", tab: "evolution" });
    await waitFor(() => expect(topTab("超级肥鱼").getAttribute("aria-selected")).toBe("true"));
    expect(document.querySelector(".n1-shell")?.getAttribute("data-page")).toBe("evolution");
    await waitFor(() => expect(inPanel("evolution").getByTestId("she-home-page").getAttribute("data-she-tab")).toBe("evolution"), { timeout: 8000 });
    await waitFor(() => expect(inPanel("evolution").getByTestId("sf-growth-title").textContent).toContain("清晨画面的留白上限与底色"), { timeout: 8000 });
    const desk = inPanel("evolution").getByTestId("m6x-triage-desk");
    await waitFor(() => {
      const selected = desk.querySelector('.ev-row-item[aria-current="true"]');
      expect(selected?.getAttribute("title")).toBe("清晨画面的留白上限与底色");
    }, { timeout: 8000 });
    await waitFor(() => expect(results.some(([, found]) => found === true)).toBe(true), { timeout: 8000 });
    const hitSeq = results.find(([, f]) => f === true)![0];
    expect(hitSeq).toBeGreaterThan(0);
    expect(peekDeepLinkQueue()).toHaveLength(0);

    emit({ type: "proposal", proposalId: "pr_missing_completely" });
    await waitFor(() => expect(results.some(([seq, found]) => seq > hitSeq && found === false)).toBe(true), { timeout: 8000 });
    const alertText = await screen.findByText("未能找到对应进化/记忆提案：可能已处理或已撤回", {}, { timeout: 8000 });
    const alertCard = alertText.closest(".sf-feedback") as HTMLElement;
    expect(alertCard).not.toBeNull();
    expect(alertCard.getAttribute("data-tone")).toBe("danger");
    expect(alertCard.getAttribute("role")).toBe("alert");
    expect(alertCard.closest('[role="dialog"]')).toBeNull();
    expect(document.querySelector('[data-testid="sf-growth-nav-note"]')?.textContent).toContain("未找到该提案");
    expect(peekDeepLinkQueue()).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "关闭导航提示" }));
    await waitFor(() => expect(screen.queryByText("未能找到对应进化/记忆提案：可能已处理或已撤回")).toBeNull());
    results.length = 0;
    emit({ type: "proposal", proposalId: "" });
    await waitFor(() => expect(inPanel("evolution").getByTestId("she-home-page").getAttribute("data-she-tab")).toBe("evolution"), { timeout: 8000 });
    await waitFor(() => expect(inPanel("evolution").getByTestId("sf-growth-bucket-pending").getAttribute("aria-selected")).toBe("true"), { timeout: 8000 });
    await waitFor(() => expect(inPanel("evolution").queryByTestId("sf-growth-nav-note")).toBeNull(), { timeout: 8000 });
    await new Promise((r) => setTimeout(r, 150));
    expect(screen.queryByText("未能找到对应进化/记忆提案：可能已处理或已撤回")).toBeNull();
    expect(results).toHaveLength(0);
    expect(peekDeepLinkQueue()).toHaveLength(0);
  }, 40000);

  it("analysis：落超级肥鱼「经验学习 → 学习批次」且 corpus_triage 分组选中，不自动弹窗、非 GET POST 数=0", async () => {
    mountShell();
    await inPanel("project").findByRole("tablist", { name: "现场内部视图" }, { timeout: 8000 });
    const nonGetBefore = ctrl.nonGetCalls().length;

    emit({ type: "analysis", groupKind: "corpus_triage" });
    await waitFor(() => expect(topTab("超级肥鱼").getAttribute("aria-selected")).toBe("true"));
    await waitFor(() => expect(inPanel("evolution").getByTestId("she-home-page").getAttribute("data-she-tab")).toBe("learning"), { timeout: 8000 });
    await waitFor(() => expect(inPanel("evolution").getByTestId("she-learning-home").getAttribute("data-learning-view")).toBe("batches"), { timeout: 8000 });
    expect(inPanel("evolution").getByTestId("sf-growth-tab-batches").getAttribute("aria-selected")).toBe("true");
    const batchesPanel = await inPanel("evolution").findByTestId("sf-growth-panel-batches", {}, { timeout: 8000 });
    await waitFor(() => expect(batchesPanel.textContent).toContain("自动初筛历史对话"), { timeout: 8000 });
    await waitFor(() => {
      const nav = batchesPanel.querySelector('nav[aria-label="分析对象"]') as HTMLElement;
      expect(nav).not.toBeNull();
      const corpusBtn = within(nav).getByRole("button", { name: /历史对话/ });
      expect(corpusBtn.getAttribute("aria-pressed")).toBe("true");
    }, { timeout: 8000 });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(ctrl.nonGetCalls().length).toBe(nonGetBefore);
    expect(peekDeepLinkQueue()).toHaveLength(0);

    emit({ type: "analysis" });
    await new Promise((r) => setTimeout(r, 120));
    expect(inPanel("evolution").getByTestId("she-home-page").getAttribute("data-she-tab")).toBe("learning");
    expect(inPanel("evolution").getByTestId("sf-growth-tab-batches").getAttribute("aria-selected")).toBe("true");
    const navAfter = batchesPanel.querySelector('nav[aria-label="分析对象"]') as HTMLElement;
    expect(within(navAfter).getByRole("button", { name: /历史对话/ }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(ctrl.nonGetCalls().length).toBe(nonGetBefore);
    expect(peekDeepLinkQueue()).toHaveLength(0);
  }, 40000);

  it("onboarding-run：弹单层 SfDialog 含真实 IngestProgressCard、不切一级页、关闭即卸载；空 runId 报错且 ack", async () => {
    mountShell();
    await inPanel("project").findByRole("tablist", { name: "现场内部视图" }, { timeout: 8000 });

    emit({ type: "onboarding-run", runId: "run_int_123" });
    const dialog = await screen.findByRole("dialog", {}, { timeout: 8000 });
    expect(dialog.textContent).toContain("入库任务进度");
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(dialog.getAttribute("data-testid") ?? dialog.querySelector("[data-testid]")?.getAttribute("data-testid")).toBeTruthy();
    expect(selectedTopTab().textContent).toBe("现场"); // does not switch main tab
    expect(peekDeepLinkQueue()).toHaveLength(0);

    // Real IngestProgressCard mounted and polled our mock status route for run_int_123.
    await waitFor(() => {
      expect(ctrl.calls.some((c) => c.url.includes("run_int_123") && c.method === "GET")).toBe(true);
    }, { timeout: 8000 });

    fireEvent.click(within(dialog).getByRole("button", { name: "关闭" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), { timeout: 8000 });
    const callsAfterClose = ctrl.calls.filter((c) => c.url.includes("run_int_123")).length;
    await new Promise((r) => setTimeout(r, 120));
    expect(ctrl.calls.filter((c) => c.url.includes("run_int_123")).length).toBe(callsAfterClose); // polling stopped after unmount

    emit({ type: "onboarding-run", runId: "   " });
    await screen.findByText("未能打开入库任务进度：任务标识为空", {}, { timeout: 8000 });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(peekDeepLinkQueue()).toHaveLength(0);
  }, 40000);

  it("叠窗防线（Medium）：已有 modal 打开时 onboarding-run 排队不开第二个 dialog；关闭后自动开且 modal 数 ≤1；卸载清理挂起定时器", async () => {
    const view = mountShell();
    await inPanel("project").findByRole("tablist", { name: "现场内部视图" }, { timeout: 8000 });

    // 1) Open a real topbar modal (OnboardingGuideEntry SfDialog titled 新手指引).
    fireEvent.click(screen.getByTestId("onboarding-guide-trigger"));
    const guideDialog = await screen.findByRole("dialog", {}, { timeout: 8000 });
    expect(guideDialog.textContent).toContain("新手指引");
    expect(document.querySelectorAll('[aria-modal="true"]').length).toBe(1);

    // 2) Dispatch onboarding-run while guide modal is open → queued, no second dialog mounted, queue acked.
    emit({ type: "onboarding-run", runId: "run_queued_99" });
    expect(document.querySelector(".n1-shell")?.getAttribute("data-pending-ingest")).toBe("run_queued_99");
    await screen.findByText("已收到入库任务进度请求，将在当前弹窗关闭后自动打开", {}, { timeout: 8000 });
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(document.querySelectorAll('[aria-modal="true"]')).toHaveLength(1);
    expect(screen.getByRole("dialog").textContent).toContain("新手指引"); // guide modal untouched, still on top alone
    expect(screen.queryByText("入库任务进度")).toBeNull();
    expect(peekDeepLinkQueue()).toHaveLength(0);

    // 3) Close the guide modal → queued ingest opens automatically; still exactly one modal.
    fireEvent.click(within(guideDialog).getByLabelText("关闭"));
    const ingestDialog = await screen.findByRole("dialog", {}, { timeout: 8000 });
    expect(ingestDialog.textContent).toContain("入库任务进度");
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(document.querySelectorAll('[aria-modal="true"]')).toHaveLength(1);
    expect(document.querySelector(".n1-shell")?.getAttribute("data-pending-ingest")).toBeNull();
    await waitFor(() => {
      expect(ctrl.calls.some((c) => c.url.includes("run_queued_99") && c.method === "GET")).toBe(true);
    }, { timeout: 8000 });

    // 4) Another onboarding-run while ingest dialog itself is open → updates same dialog in place, never stacks.
    emit({ type: "onboarding-run", runId: "run_replace_100" });
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(document.querySelectorAll('[aria-modal="true"]')).toHaveLength(1);
    await waitFor(() => {
      expect(ctrl.calls.some((c) => c.url.includes("run_replace_100") && c.method === "GET")).toBe(true);
    }, { timeout: 8000 });

    // 5) Pending ingest while unmounting shell mid-queue → cleanup cancels timers; never opens after modal closes.
    fireEvent.click(within(ingestDialog).getByRole("button", { name: "关闭" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), { timeout: 8000 });
    fireEvent.click(screen.getByTestId("onboarding-guide-trigger"));
    await screen.findByRole("dialog", {}, { timeout: 8000 });
    emit({ type: "onboarding-run", runId: "run_cancelled_on_unmount" });
    expect(document.querySelector(".n1-shell")?.getAttribute("data-pending-ingest")).toBe("run_cancelled_on_unmount");
    view.unmount();
    cleanup();
    // Close the guide via its onClose button (portal persists outside unmounted RTL root? cleanup unmounts portals; verify 0 ingest).
    document.querySelectorAll('[role="dialog"] [aria-label="关闭"], .sf-dialog-close').forEach((el) => {
      if (el instanceof HTMLElement) fireEvent.click(el);
    });
    await new Promise((r) => setTimeout(r, 350));
    expect(screen.queryByText("入库任务进度")).toBeNull();
    expect(document.querySelectorAll('[aria-modal="true"]').length).toBe(0);
  }, 40000);

  it("session：调 props.openSession 传 sessionId 且不切换一级 tab；500ms 同 id 去重；openSession 失败非阻断提示", async () => {
    const openSession = vi.fn();
    mountShell({ openSession });
    fireEvent.click(topTab("记忆"));
    await inPanel("knowledge").findByTestId("memory-workspace", {}, { timeout: 8000 });

    const t0 = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(t0);

    emit({ type: "session", sessionId: "host-sess-alpha" });
    expect(openSession).toHaveBeenCalledWith("host-sess-alpha");
    expect(topTab("记忆").getAttribute("aria-selected")).toBe("true");

    // Same id within 500ms (even as a fresh object reference via direct bus dispatch) → deduped to 1 call.
    const countAlpha = openSession.mock.calls.filter((c) => c[0] === "host-sess-alpha").length;
    nowSpy.mockReturnValue(t0 + 200);
    act(() => {
      sfNavEventTarget.dispatchEvent(new CustomEvent(SF_NAVIGATE_EVENT, { detail: { type: "session", sessionId: "host-sess-alpha" } }));
      sfNavEventTarget.dispatchEvent(new CustomEvent(SF_NAVIGATE_EVENT, { detail: { type: "session", sessionId: "host-sess-alpha" } }));
    });
    expect(openSession.mock.calls.filter((c) => c[0] === "host-sess-alpha")).toHaveLength(countAlpha);

    // Different id opens immediately; same id after 500ms opens again.
    nowSpy.mockReturnValue(t0 + 250);
    emit({ type: "session", sessionId: "host-sess-beta" });
    expect(openSession).toHaveBeenCalledWith("host-sess-beta");
    nowSpy.mockReturnValue(t0 + 800);
    emit({ type: "session", sessionId: "host-sess-alpha" });
    expect(openSession.mock.calls.filter((c) => c[0] === "host-sess-alpha").length).toBe(countAlpha + 1);
    nowSpy.mockRestore();

    // Error path: host throws → non-blocking role=alert with reason, dismissible, queue clean.
    openSession.mockImplementationOnce(() => { throw new Error("该会话不存在或已归档"); });
    act(() => { sfNavEventTarget.dispatchEvent(new CustomEvent(SF_NAVIGATE_EVENT, { detail: { type: "session", sessionId: "host-gone" } })); });
    const alertEl = await screen.findByRole("alert");
    expect(alertEl.textContent).toContain("未能打开该会话");
    expect(alertEl.textContent).toContain("该会话不存在或已归档");
    fireEvent.click(screen.getByRole("button", { name: "关闭导航提示" }));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(peekDeepLinkQueue()).toHaveLength(0);
  });

  it("S5 DailyHome：日常页内发送只走 /send 不调 openSession；完整会话按钮经 openSessionForShe 传当前 hostSessionId，宿主失败如实提示", async () => {
    const openSession = vi.fn();
    const first = mountShell({ openSession });
    fireEvent.click(topTab("超级肥鱼"));
    await waitFor(() => expect(inPanel("evolution").getByTestId("she-home-chat-empty")).toBeTruthy(), { timeout: 8000 });

    const input = inPanel("evolution").getByTestId("she-home-chat-input") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "从壳测试发一句日常直连" } });
    fireEvent.click(inPanel("evolution").getByTestId("she-home-chat-submit"));
    await waitFor(() => expect(inPanel("evolution").getByTestId("she-home-enqueued")).toBeTruthy(), { timeout: 8000 });
    const sendCalls = ctrl.calls.filter((c) => c.method === "POST" && c.path.endsWith("/home/daily-session/send"));
    expect(sendCalls).toHaveLength(1);
    expect((sendCalls[0]!.body as { sessionId: string }).sessionId).toBe("host-flagship-1");
    expect(openSession).not.toHaveBeenCalled();

    fireEvent.click(inPanel("evolution").getByTestId("she-home-open-session"));
    await waitFor(() => expect(openSession).toHaveBeenCalledWith("host-flagship-1"), { timeout: 8000 });
    await inPanel("evolution").findByText("已为你打开会话", {}, { timeout: 8000 });
    expect(openSession.mock.calls.every((args) => args[0] !== undefined)).toBe(true);
    first.unmount();
    cleanup();
    clearSuperfishCache();

    const failingOpen = vi.fn(() => { throw new Error("宿主窗口不存在"); });
    mountShell({ openSession: failingOpen });
    fireEvent.click(topTab("超级肥鱼"));
    await waitFor(() => expect(inPanel("evolution").getByTestId("she-home-chat-empty")).toBeTruthy(), { timeout: 8000 });
    fireEvent.click(inPanel("evolution").getByTestId("she-home-open-session"));
    await waitFor(() => expect(failingOpen).toHaveBeenCalledWith("host-flagship-1"), { timeout: 8000 });
    await waitFor(() => {
      const notice = inPanel("evolution").getByTestId("she-home-chat-notice");
      expect(notice.getAttribute("role")).toBe("alert");
      expect(notice.textContent).toContain("未能自动打开会话");
      expect(notice.textContent).toContain("宿主窗口不存在");
    }, { timeout: 8000 });
    expect(inPanel("evolution").queryByText("已为你打开会话")).toBeNull();
    expect(inPanel("evolution").getByTestId("she-home-chat-notice").textContent).not.toContain("已为你打开会话");
  }, 40000);
});

describe("4. 记忆凭据镜头（旧设置凭据深链兼容）卸载擦除、重访干净、安全设置真实定位与离开守卫", () => {
  it("旧 settings/storage/credential-library 兼容落 记忆→密码与凭证：模拟敏感值可查看，切安全设置即卸载并擦除，重访干净；安全设置锚点仍真实定位", async () => {
    mountShell();
    emit({ type: "settings", section: "storage", anchor: "credential-library" });
    // The retired settings credential address is compatibility-only: the single credential home is
    // 记忆 → 密码与凭证. It must never render the old settings credential panel again.
    await waitFor(() => expect(topTab("记忆").getAttribute("aria-selected")).toBe("true"), { timeout: 8000 });
    const memory = await inPanel("knowledge").findByTestId("memory-workspace", {}, { timeout: 8000 });
    await waitFor(() => expect(memory.getAttribute("data-lens")).toBe("credentials"), { timeout: 8000 });
    expect(topTab("设置").getAttribute("aria-selected")).toBe("false");
    expect(document.getElementById("credential-library")).toBeNull();
    expect(document.querySelector('[data-setting-anchor="credential-library"]')).toBeNull();
    expect(peekDeepLinkQueue()).toHaveLength(0);

    // Real new page: CredentialLens reuses the single global CredentialLibrary (GET /library only;
    // list/detail show metadata, never plaintext until an explicit reveal).
    const credLens = await inPanel("knowledge").findByTestId("credential-lens", {}, { timeout: 8000 });
    expect(within(credLens).getByTestId("credential-surface")).toBeTruthy();
    const credRoot = await waitFor(() => {
      const el = credLens.querySelector(".sf-library") as HTMLElement | null;
      expect(el).not.toBeNull();
      return el!;
    }, { timeout: 8000 });
    expect(credLens.textContent).not.toContain("demo-secret-123");
    const listAside = credRoot.querySelector('aside[aria-label="目录"]') as HTMLElement;
    expect(listAside).not.toBeNull();
    const titleEl = await within(listAside).findByText("全局发布凭据", {}, { timeout: 8000 });
    fireEvent.click(titleEl.closest("button") ?? titleEl);
    expect(credLens.textContent).not.toContain("demo-secret-123");
    const revealBtn = await within(credRoot).findByRole("button", { name: "查看明文" }, { timeout: 8000 });
    fireEvent.click(revealBtn);
    await waitFor(() => expect(credRoot.textContent).toContain("demo-secret-123"), { timeout: 8000 });
    expect(peekDeepLinkQueue()).toHaveLength(0);

    // Deep-link to security bot-policy-panel is NOT a credential address: it still opens 设置 and
    // scrolls to the real security anchor. Leaving 记忆 deactivates/unmounts the credential lens at once.
    scrolledElements.length = 0;
    emit({ type: "settings", section: "security", anchor: "bot-policy-panel" });
    await waitFor(() => {
      const el = document.getElementById("bot-policy-panel");
      expect(el).not.toBeNull();
      expect(el!.getAttribute("data-setting-flash")).toBe("1");
      expect(scrolledElements.some((s) => s === el)).toBe(true);
    }, { timeout: 8000 });
    expect(topTab("设置").getAttribute("aria-selected")).toBe("true");
    expect(topTab("记忆").getAttribute("aria-selected")).toBe("false");
    expect(document.getElementById("credential-lens")).toBeNull();
    expect(document.body.textContent).not.toContain("demo-secret-123");

    // Security panel has exactly ONE PoliciesSection instance (single source, no PolicySettingsPanel duplicate).
    const policyAnchor = document.getElementById("bot-policy-panel")!;
    expect(policyAnchor.getAttribute("data-setting-anchor")).toBe("bot-policy-panel");
    expect(within(policyAnchor).getByText("权限模拟测试")).toBeTruthy();
    const securitySlot = document.querySelector('[data-group-slot="security"]') as HTMLElement;
    expect(within(securitySlot).getAllByText("权限模拟测试")).toHaveLength(1);
    expect(peekDeepLinkQueue()).toHaveLength(0);

    // Revisit through the same legacy credential address: the lens remounts cleanly, with no plaintext residue.
    emit({ type: "settings", section: "storage", anchor: "credential-library" });
    await waitFor(() => expect(topTab("记忆").getAttribute("aria-selected")).toBe("true"), { timeout: 8000 });
    await waitFor(() => expect(inPanel("knowledge").getByTestId("memory-workspace").getAttribute("data-lens")).toBe("credentials"), { timeout: 8000 });
    const revisited = await inPanel("knowledge").findByTestId("credential-lens", {}, { timeout: 8000 });
    await waitFor(() => expect(revisited.querySelector(".sf-library")).not.toBeNull(), { timeout: 8000 });
    expect(document.body.textContent).not.toContain("demo-secret-123");
  }, 40000);

  it("真实离开守卫联动：现场草稿 dirty 拦截手动切页与跨页深链；取消不写 navState 不重放，proceed 放行才切", async () => {
    mountShell();
    const noteArea = (await inPanel("project").findByLabelText("修改想法", {}, { timeout: 8000 })) as HTMLTextAreaElement;
    fireEvent.change(noteArea, { target: { value: "未提交的现场修改草稿，绝不能静默丢弃" } });

    fireEvent.click(topTab("作品"));
    const guardDialog = await screen.findByRole("dialog", {}, { timeout: 8000 });
    expect(guardDialog.textContent).toContain("还有没提交的草稿");
    expect(topTab("现场").getAttribute("aria-selected")).toBe("true");
    expect(topTab("作品").getAttribute("aria-selected")).toBe("false");

    fireEvent.click(within(guardDialog).getByRole("button", { name: "继续编辑" }));
    await waitFor(() => expect(screen.queryByText("还有没提交的草稿")).toBeNull());
    expect((inPanel("project").getByLabelText("修改想法") as HTMLTextAreaElement).value).toBe("未提交的现场修改草稿，绝不能静默丢弃");

    emit({ type: "bot", botId: "bot_designer", tab: "functions" });
    const guardDialog2 = await screen.findByRole("dialog", {}, { timeout: 8000 });
    expect(guardDialog2.textContent).toContain("还有没提交的草稿");
    expect(peekDeepLinkQueue()).toHaveLength(0);
    expect(topTab("现场").getAttribute("aria-selected")).toBe("true");

    fireEvent.click(within(guardDialog2).getByRole("button", { name: "继续编辑" }));
    await waitFor(() => expect(screen.queryByText("还有没提交的草稿")).toBeNull());
    expect(topTab("现场").getAttribute("aria-selected")).toBe("true");

    fireEvent.change(inPanel("project").getByLabelText("修改想法"), { target: { value: "" } });
    fireEvent.click(topTab("伙伴"));
    await inPanel("bot").findByTestId("partners-studio", {}, { timeout: 8000 });
    await waitFor(() => expect(inPanel("bot").getByTestId("partners-count").textContent).not.toContain("正在读取"), { timeout: 8000 });
    expect(inPanel("bot").getByTestId("partners-studio").getAttribute("data-sfp-lens")).toBe("all");
    expect(inPanel("bot").getByTestId("partners-studio").getAttribute("data-sfp-detail-open")).toBe("false");
    expect(document.querySelector('[data-testid="partner-detail-dialog"]')).toBeNull();

    fireEvent.click(topTab("现场"));
    const noteAgain = (await inPanel("project").findByLabelText("修改想法", {}, { timeout: 8000 })) as HTMLTextAreaElement;
    fireEvent.change(noteAgain, { target: { value: "再次留下未提交草稿" } });
    emit({ type: "bot", botId: "bot_designer", tab: "functions" });
    const guardDialog3 = await screen.findByRole("dialog", {}, { timeout: 8000 });
    fireEvent.click(within(guardDialog3).getByRole("button", { name: "放弃修改并离开" }));
    await waitFor(() => expect(topTab("伙伴").getAttribute("aria-selected")).toBe("true"), { timeout: 8000 });
    await waitFor(() => expect(inPanel("bot").getByTestId("partners-studio").getAttribute("data-sfp-detail-open")).toBe("true"), { timeout: 8000 });
    const detailDialog = await screen.findByTestId("partner-detail-dialog", {}, { timeout: 8000 });
    await waitFor(() => expect(within(detailDialog).getByTestId("detail-tab-functions").getAttribute("aria-selected")).toBe("true"), { timeout: 8000 });
    expect(detailDialog.textContent).toContain("体验设计师");
    expect(peekDeepLinkQueue()).toHaveLength(0);
  }, 60000);
});

describe("5. 全局搜索 Ctrl+K、首次卡锚点与源码纪律", () => {
  it("Ctrl+K 打开单层 GlobalSearchDialog；点击项目结果经统一 navigator 触发深链并关闭弹窗且不双消费", async () => {
    const navInstance = createSuperfishNavigator({ surface: "main" });
    mountShell({}, navInstance);
    await inPanel("project").findByRole("tablist", { name: "现场内部视图" }, { timeout: 8000 });

    fireEvent.click(topTab("作品"));
    await inPanel("works").findByRole("heading", { name: "作品库" }, { timeout: 8000 });

    act(() => {
      fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    });
    const dialog = await screen.findByRole("dialog", {}, { timeout: 8000 });
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    const input = dialog.querySelector("input") as HTMLInputElement;
    expect(input).not.toBeNull();
    fireEvent.change(input, { target: { value: "晨光短片" } });

    await waitFor(() => {
      const opts = within(dialog).queryAllByRole("option");
      expect(opts.some((o) => o.textContent?.includes("晨光短片"))).toBe(true);
    }, { timeout: 8000 });
    const option = within(dialog).getAllByRole("option").find((o) => o.textContent?.includes("晨光短片"))!;
    fireEvent.click(option);

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), { timeout: 8000 });
    await waitFor(() => expect(topTab("现场").getAttribute("aria-selected")).toBe("true"));
    expect(peekDeepLinkQueue()).toHaveLength(0);
  }, 40000);

  it("全局搜索点击会话结果经 handleOpenAnySession 把 sessionUid 映射为 SessionDto.sessionId 后打开宿主会话", async () => {
    const openSession = vi.fn();
    mountShell({ openSession });
    await inPanel("project").findByRole("tablist", { name: "现场内部视图" }, { timeout: 8000 });

    fireEvent.click(screen.getByRole("button", { name: "全局搜索" }));
    const dialog = await screen.findByRole("dialog", {}, { timeout: 8000 });
    const input = dialog.querySelector("input") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "封面打磨" } });

    await waitFor(() => {
      const opts = within(dialog).queryAllByRole("option");
      expect(opts.some((o) => o.textContent?.includes("封面打磨会话"))).toBe(true);
    }, { timeout: 8000 });
    const option = within(dialog).getAllByRole("option").find((o) => o.textContent?.includes("封面打磨会话"))!;
    fireEvent.click(option);

    await waitFor(() => expect(openSession).toHaveBeenCalledWith("host-work-1"), { timeout: 8000 }); // s.sessionId, not undefined / s.id
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(peekDeepLinkQueue()).toHaveLength(0);
  }, 40000);

  it("首次卡在壳公共层恰好挂载一次 OnboardingFirstRunCard（不在懒挂载项目分支/面板循环内）", () => {
    const source = readFileSync(join(process.cwd(), "src/client/stage-n1/shell/index.tsx"), "utf8");
    expect(source).toContain('import { OnboardingFirstRunCard } from "../../onboarding/OnboardingFirstRunCard.tsx"');
    expect((source.match(/<OnboardingFirstRunCard\b/g) ?? []).length).toBe(1);
    expect(source).not.toContain("SHELL_ONBOARDING_FIRST_RUN_CARD_SLOT");
    const renderPanelStart = source.indexOf("const renderPanelInner");
    const rootReturn = source.indexOf("return (\n    <StudioContext.Provider");
    expect(renderPanelStart).toBeGreaterThan(0);
    expect(rootReturn).toBeGreaterThan(renderPanelStart);
    expect(source.slice(renderPanelStart, rootReturn)).not.toContain("<OnboardingFirstRunCard");
    const rootJsx = source.slice(rootReturn);
    const mountIdx = rootJsx.indexOf("<OnboardingFirstRunCard />");
    expect(mountIdx).toBeGreaterThan(rootJsx.indexOf("className=\"n1-shell sf-soul-shell\""));
    expect(mountIdx).toBeLessThan(rootJsx.indexOf("<FeedbackLayer>"));
    expect(rootJsx.slice(rootJsx.indexOf("SOUL_TABS.map"))).not.toContain("<OnboardingFirstRunCard");
    expect(source).not.toContain("工作线");
    expect(source).not.toContain("color-mix(");
  });
});
