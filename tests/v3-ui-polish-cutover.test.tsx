// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PanelErrorBoundary, createMainWithWorkspace } from "../src/client/index.tsx";
import { listBoundRailSessions } from "../src/client/sidebar-rail/client.ts";
import { Corpus } from "../src/client/stage-n1/knowledge/Corpus.tsx";
import { installSoulShellMockFetch } from "./soul-shell-mock-fetch";
import { clearDeepLinkQueue } from "../src/client/platform/navigator.ts";
import { clearSuperfishCache, uiMemory } from "../src/client/cache.ts";

const stored = new Map<string, string>();
const storageStub = {
  getItem: (key: string) => stored.get(key) ?? null,
  setItem: (key: string, value: string) => { stored.set(key, value); },
  removeItem: (key: string) => { stored.delete(key); },
  clear: () => { stored.clear(); },
  key: (index: number) => Array.from(stored.keys())[index] ?? null,
  get length() { return stored.size; },
};

beforeEach(() => {
  stored.clear();
  Object.defineProperty(window, "localStorage", { configurable: true, value: storageStub });
});

afterEach(() => {
  cleanup();
  clearDeepLinkQueue();
  clearSuperfishCache();
  stored.clear();
  window.history.replaceState(null, "", "/");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("经典壳退役反向守卫：只存在灵魂 2A 壳", () => {
  it("入口源码不再引用经典壳、classic 分支、URL 参数或 localStorage 开关", () => {
    const src = readFileSync(join(process.cwd(), "src/client/index.tsx"), "utf8");
    expect(src).not.toContain("./App.tsx");
    expect(src).not.toContain("SuperfishMainPanel");
    expect(src).not.toContain("sf.ui.classicMode");
    expect(src).not.toContain("readInitialClassicMode");
    expect(src).not.toContain("CLASSIC_MODE_STORAGE_KEY");
    expect(src).not.toContain("onOpenClassic");
    expect(src).not.toContain("?classic=1");
    expect(src).not.toContain("经典高级设置面板");
    expect(src).not.toContain("返回主界面");
  });

  it("即使 URL 带 classic=1 且 localStorage 记住旧经典开关，也只会渲染灵魂壳；设置中无经典入口", async () => {
    installSoulShellMockFetch();
    uiMemory.lastSettingsGroup = "prefs";
    window.localStorage.setItem("sf.ui.classicMode", "1");
    window.history.replaceState(null, "", "/?tab=knowledge&classic=1");
    const openSession = vi.fn(() => ({ ok: true as const }));
    const Main = createMainWithWorkspace(openSession);

    render(<Main />);
    // 灵魂壳：6 个一级入口，由 ?tab=knowledge 决定初始页签。
    for (const [id, label] of [["project", "现场"], ["works", "作品"], ["knowledge", "记忆"], ["bot", "伙伴"], ["evolution", "超级肥鱼"], ["settings", "设置"]]) {
      expect(document.getElementById(`sf-soul-tab-${id}`)?.textContent).toBe(label);
    }
    expect(document.getElementById("sf-soul-tab-knowledge")?.getAttribute("aria-selected")).toBe("true");
    expect(screen.queryByRole("group", { name: "界面视图切换" })).toBeNull();
    expect(screen.queryByTestId("classic-workbench")).toBeNull();
    expect(screen.queryByText("经典高级设置面板（二级入口）")).toBeNull();
    expect(screen.queryByRole("button", { name: "返回主界面" })).toBeNull();
    expect(document.body.textContent).not.toContain("您");
    expect(document.body.textContent).not.toContain("经典高级设置面板");

    // 设置页的「超级肥鱼」模块只剩本体入口与更多设置，无任何经典面板按钮。
    fireEvent.click(document.getElementById("sf-soul-tab-settings")!);
    const settingsNav = await screen.findByRole("navigation", { name: "设置分组" });
    fireEvent.click(within(settingsNav).getByRole("button", { name: "超级肥鱼" }));
    await waitFor(() => expect(screen.getAllByRole("button", { name: "唤醒超级肥鱼" }).length).toBeGreaterThan(0));
    expect(screen.queryByRole("button", { name: /经典高级设置面板|经典面板/ })).toBeNull();
    expect(screen.getAllByRole("button", { name: "存储与语料" }).length).toBeGreaterThan(0);
    // 旧 localStorage 开关不会被清除或写回；但它不影响渲染。
    expect(window.localStorage.getItem("sf.ui.classicMode")).toBe("1");
    expect(screen.queryByTestId("classic-workbench")).toBeNull();
  });
});

describe("listBoundRailSessions 过滤已归档会话", () => {
  it("同一项目返回 status: archived 与 active 各一条时只保留 active（archived: true 也跳过）", async () => {
    const fetchImpl = vi.fn(async (input: unknown) => {
      const url = String(input);
      if (url === "/superfish/api/n1/projects") {
        return Response.json({ ok: true, error: null, data: [{ id: "p1", name: "项目甲", archived: false }] });
      }
      if (url === "/superfish/api/n1/projects/p1/sessions") {
        return Response.json({ ok: true, error: null, data: [
          { sessionUid: "live-1", hostSessionId: "host-1", name: "活跃会话", botName: "小鲸", status: "active" },
          { sessionUid: "old-1", hostSessionId: "host-2", name: "已归档会话", botName: "小鲸", status: "archived" },
          { sessionUid: "old-2", hostSessionId: "host-3", name: "已归档旧数据", botName: null, archived: true },
          { sessionUid: "live-2", hostSessionId: "host-4", name: "另一条活跃", botName: null, status: "active" },
        ] });
      }
      throw new Error(`unexpected ${url}`);
    }) as unknown as typeof fetch;

    const options = await listBoundRailSessions({ fetchImpl });
    expect(options.map(option => option.sessionUid)).toEqual(["live-1", "live-2"]);
  });
});

describe("知识语料中列：会话卡片不横向裁字、无横向滚动条", () => {
  it("列表/卡片/标题/元信息均按容器宽度换行并隐藏横向溢出，字号不低于 15px", async () => {
    const row = {
      host: "dsh", sessionId: "s-layout-1", volumeId: "v1", sessionUid: null,
      title: "一段很长很长的会话标题用于确认不会把卡片横向撑破", workspace: "", projectId: "p1",
      botId: null, botName: "小鲸", lastEventAt: "2026-12-20T10:00:00.000Z", segmentCount: 42,
    };
    const client = {
      getCorpusFacets: vi.fn(async () => ({ projects: [], hosts: [], bots: [], volumes: [], warnings: [] })),
      listCorpusSessions: vi.fn(async () => ({ items: [row], nextCursor: null, warnings: [] })),
      searchCorpus: vi.fn(async () => ({ items: [], nextCursor: null, warnings: [] })),
      getCorpusTranscript: vi.fn(async () => { throw new Error("no-transcript"); }),
      getCorpusSegment: vi.fn(async () => { throw new Error("no-segment"); }),
      excerptCorpusToMemory: vi.fn(async () => ({ memoryId: "m1", status: "pending" })),
      proposeCorpusResource: vi.fn(async () => ({ id: "r1", status: "pending" })),
    };
    render(<Corpus client={client as never} openSession={vi.fn()} />);
    await screen.findByText("一段很长很长的会话标题用于确认不会把卡片横向撑破");

    const list = document.querySelector(".n1k-clist") as HTMLElement;
    expect(list.style.width).toBe("100%");
    expect(list.style.boxSizing).toBe("border-box");
    expect(list.style.overflowX).toBe("hidden");
    expect(list.style.minWidth).toBe("0px");
    expect(list.style.gridTemplateColumns).toBe("minmax(0, 1fr)");

    const card = document.querySelector(".n1k-ccard") as HTMLElement;
    expect(card.style.display).toBe("flex");
    expect(card.style.flexDirection).toBe("column");
    expect(card.style.gap).toBe("6px");
    expect(card.style.width).toBe("100%");
    expect(card.style.boxSizing).toBe("border-box");
    expect(card.style.minWidth).toBe("0px");
    expect(card.style.overflow).toBe("hidden");

    const titleButton = card.querySelector(".n1k-ctitle") as HTMLElement;
    expect(titleButton.tagName).toBe("BUTTON");
    expect(titleButton.style.whiteSpace).toBe("normal");
    expect(titleButton.style.width).toBe("100%");

    const title = card.querySelector("strong.n1k-cut") as HTMLElement;
    expect(title.style.whiteSpace).toBe("normal");
    expect(title.style.overflowWrap).toBe("anywhere");
    expect(title.style.maxWidth).toBe("100%");
    expect(Number.parseFloat(title.style.fontSize)).toBeGreaterThanOrEqual(15);

    const meta = card.querySelector(".n1k-cmeta") as HTMLElement;
    expect(meta.textContent).toContain("42 段");
    expect(meta.style.whiteSpace).toBe("normal");
    expect(meta.style.overflowWrap).toBe("anywhere");
    expect(meta.style.maxWidth).toBe("100%");
    expect(Number.parseFloat(meta.style.fontSize)).toBeGreaterThanOrEqual(15);
  });

  it("panel error boundary renders readable alert text at fontSize >= 15px", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const Boom = (): never => { throw new Error("boom-test"); };
      render(<PanelErrorBoundary label="测试面板"><Boom /></PanelErrorBoundary>);
      const alert = screen.getByRole("alert") as HTMLElement;
      expect(alert.style.fontSize).toBe("15px");
      expect(alert.textContent).toContain("测试面板 渲染失败");
      expect(alert.textContent).toContain("boom-test");
    } finally {
      spy.mockRestore();
    }
  });
});
