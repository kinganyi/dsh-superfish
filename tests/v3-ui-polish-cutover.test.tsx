// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PanelErrorBoundary, createMainWithWorkspace, readInitialClassicMode } from "../src/client/index.tsx";
import { listBoundRailSessions } from "../src/client/sidebar-rail/client.ts";
import { Corpus } from "../src/client/stage-n1/knowledge/Corpus.tsx";

vi.mock("../src/client/App.tsx", () => ({
  SuperfishMainPanel: () => <div data-testid="classic-workbench">完整经典工作台</div>,
  SuperfishBrandMark: () => <span aria-hidden="true" />,
}));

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
  stored.clear();
  window.history.replaceState(null, "", "/");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("界面视图切换：N1 三页 ↔ 完整经典界面", () => {
  it("readInitialClassicMode 优先级矩阵：URL classic=1 > 本地存储 1 > 默认 false，异常安全回退 false", () => {
    expect(readInitialClassicMode("?classic=1", () => "0")).toBe(true);
    expect(readInitialClassicMode("?tab=knowledge", () => "1")).toBe(true);
    expect(readInitialClassicMode("?classic=0", () => null)).toBe(false);
    expect(readInitialClassicMode("", () => null)).toBe(false);
    expect(readInitialClassicMode("?classic=1", () => { throw new Error("storage blocked"); })).toBe(true);
    expect(readInitialClassicMode("?tab=knowledge", () => { throw new Error("storage blocked"); })).toBe(false);
    const stored = vi.fn(() => "1");
    expect(readInitialClassicMode("?classic=1", stored)).toBe(true);
    expect(stored).not.toHaveBeenCalled();
  });

  it("默认渲染 N1 三页；一键切完整经典界面并持久化 localStorage 与 URL；重挂自动进入经典；可切回三页", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ ok: true, data: [], error: null })));
    window.history.replaceState(null, "", "/?tab=knowledge");
    const openSession = vi.fn(() => ({ ok: true as const }));
    const Main = createMainWithWorkspace(openSession);

    const view = render(<Main />);
    expect(screen.getByRole("group", { name: "界面视图切换" })).toBeTruthy();
    const toN1 = screen.getByRole("button", { name: "三页总览" });
    const toClassic = screen.getByRole("button", { name: "完整经典界面" });
    expect(toN1.style.fontSize).toBe("15px");
    expect(toClassic.style.fontSize).toBe("15px");
    expect(toN1.getAttribute("aria-pressed")).toBe("true");
    expect(toClassic.getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByRole("tab", { name: "项目跟进" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "知识记忆" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "伙伴 BOT" })).toBeTruthy();
    expect(document.body.textContent).not.toContain("您");

    fireEvent.click(toClassic);
    await waitFor(() => expect(screen.getByTestId("classic-workbench")).toBeTruthy());
    expect(window.localStorage.getItem("sf.ui.classicMode")).toBe("1");
    expect(new URL(window.location.href).searchParams.get("classic")).toBe("1");
    expect(new URL(window.location.href).searchParams.get("tab")).toBe("knowledge");
    expect(screen.getByRole("button", { name: "完整经典界面" }).getAttribute("aria-pressed")).toBe("true");

    fireEvent.click(screen.getByRole("button", { name: "三页总览" }));
    await waitFor(() => expect(screen.queryByTestId("classic-workbench")).toBeNull());
    expect(window.localStorage.getItem("sf.ui.classicMode")).toBe("0");
    expect(new URL(window.location.href).searchParams.get("classic")).toBeNull();
    expect(screen.getByRole("tab", { name: "项目跟进" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "完整经典界面" }));
    await waitFor(() => expect(screen.getByTestId("classic-workbench")).toBeTruthy());
    view.unmount();

    // 模拟重开：URL 不再带 classic，但同一 localStorage 里记住了上次选择。
    window.history.replaceState(null, "", "/");
    const again = render(<Main />);
    expect(screen.getByTestId("classic-workbench")).toBeTruthy();
    expect(screen.getByRole("button", { name: "完整经典界面" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "三页总览" }));
    await waitFor(() => expect(screen.queryByTestId("classic-workbench")).toBeNull());
    expect(window.localStorage.getItem("sf.ui.classicMode")).toBe("0");
    expect(new URL(window.location.href).searchParams.get("classic")).toBeNull();
    expect(screen.getByRole("tab", { name: "知识记忆" })).toBeTruthy();
    again.unmount();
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
