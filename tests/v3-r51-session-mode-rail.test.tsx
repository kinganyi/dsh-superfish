// @vitest-environment jsdom
/**
 * R-51：右栏第 4 页签「会话模式」+ 项目资料一行轻工具条（搜索/筛选 + 小眼睛 + 管理 + ⋯ 提示词）。
 * 锁定：四页签纯文字布局、可滚动契约、核验说明折叠、作用域隔离、菜单收纳与字号/文案门禁。
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SidebarRailView, RAIL_TABS } from "../src/client/sidebar-rail/view.tsx";
import { railPrint } from "../src/client/sidebar-rail/railPrint.ts";
import { sidebarRailCss } from "../src/client/sidebar-rail/styles.ts";
import { createSidebarRailStore } from "../src/client/sidebar-rail/store.ts";
import { clearRememberedViewTabs } from "../src/client/sidebar-rail/state.ts";
import { getLibraryStore, resetLibraryStores } from "../src/client/library-core/store.ts";
import { clearSuperfishCache } from "../src/client/cache.ts";
import type { RailClient } from "../src/client/sidebar-rail/client.ts";
import type { RailContextDto } from "../src/shared/sidebar-rail-contract.ts";

const TS = "2026-12-29T10:00:00.000Z";
const ROOT = process.cwd();
const originalFetch = globalThis.fetch;

interface Call {
  readonly method: string;
  readonly path: string;
  readonly search: URLSearchParams;
  readonly body: any;
}
let calls: Call[] = [];

function jsonResponse(payload: unknown, status = 200): Response {
  const text = JSON.stringify(payload);
  return { ok: status >= 200 && status < 300, status, text: async () => text } as unknown as Response;
}
function apiOk(data: unknown): Response {
  return jsonResponse({ ok: true, data, error: null, meta: { ts: "2026-12-28T00:00:00.000Z", durationMs: 1 } });
}
function apiFail(message: string, code = "TEST_FAIL", status = 400): Response {
  return jsonResponse({ ok: false, data: null, error: { code, message }, meta: { ts: "2026-12-28T00:00:00.000Z", durationMs: 1 } }, status);
}

const context: RailContextDto = {
  sessionUid: "s1", hostSessionId: "h1", sessionTitle: "会话一", projectId: "p1", projectName: "项目一",
  botId: "b1", botName: "小鲸", role: "worker", roleLabel: "执行", streamId: "st1", executorLabel: "本机",
  mountedFunctions: [], pendingCount: 0,
};

function railMocks(over: Record<string, unknown> = {}) {
  return {
    getContext: vi.fn(async () => context),
    getContextReceipt: vi.fn(),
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

type TestItem = Record<string, unknown> & { id: string; kind: string; title: string; state: string; version: number };
function libItem(patch: Partial<TestItem> & { id: string; kind: string; title: string; state: string }): TestItem {
  return {
    version: 1, account: "", note: "", links: [], source: "owner", sessionId: null, botId: null,
    updatedAt: TS, environment: "", location: "", ...patch,
  };
}

const ACTIVE_DOC = libItem({
  id: "d1", kind: "document", title: "项目规范", state: "active",
  location: "D:\\docs\\spec.md", note: "现行资料说明",
});
const PENDING_DOC = libItem({
  id: "p1", kind: "document", title: "待确认规范", state: "pending",
  location: "D:\\docs\\pending.md", note: "待确认说明",
});
const ITEMS = [ACTIVE_DOC, PENDING_DOC];

async function setupRail(items: TestItem[] = ITEMS, over: Record<string, unknown> = {}) {
  const m = railMocks();
  const lib = {
    snapshot: vi.fn(async () => ({ items, projects: [], members: [], supported: true, sources: [] })),
    mutate: vi.fn(async () => ({ saved: true as const, id: "x" })),
    source: vi.fn(async () => ({ title: "项目规范", text: "规范正文预览", truncated: false })),
    authorizeForSession: vi.fn(async () => ({ ok: true, message: "已授权本会话使用该凭据。", credentialExposed: false as const })),
    ...over,
  };
  resetLibraryStores();
  getLibraryStore("p1", { client: lib as never });
  const store = createSidebarRailStore(m as unknown as RailClient, { uuid: () => "req-1" });
  await store.setSessionUid("s1");
  return { m, lib, store };
}

async function renderRail(items: TestItem[] = ITEMS, over: Record<string, unknown> = {}) {
  const ctx = await setupRail(items, over);
  const view = render(<SidebarRailView store={ctx.store} />);
  await screen.findByText(items[0]!.title, { selector: "strong" });
  return { ...ctx, ...view };
}

// Node 24 shadows jsdom's window.localStorage with an unavailable built-in (same shim as v3-fb-r49-materials-eye.test.tsx).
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

/** Global fetch intercept: only GET /agent-links/catalog & /binding are needed for a real AgentLinkPanel; no POST expected. */
function installFetch(): void {
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : (input as Request).url;
    const url = new URL(raw, "http://localhost");
    let body: any = null;
    if (typeof init?.body === "string") {
      try { body = JSON.parse(init.body); } catch { body = init.body; }
    }
    const call: Call = { method: (init?.method ?? "GET").toUpperCase(), path: url.pathname, search: url.searchParams, body };
    calls.push(call);
    if (call.path.endsWith("/agent-links/catalog")) {
      return apiOk({
        devices: [{ deviceId: "local", label: "本机", online: true }],
        entries: [],
        directReady: true,
        commandReady: true,
      });
    }
    if (call.path.endsWith("/agent-links/binding")) return apiOk({ binding: null });
    return apiFail(`unhandled ${call.method} ${call.path}`, "NOT_FOUND", 404);
  }) as unknown as typeof fetch;
}

function rulesOf(css: string): Array<{ selector: string; body: string }> {
  const out: Array<{ selector: string; body: string }> = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(css)) !== null) {
    out.push({
      selector: match[1]!.replace(/\/\*[\s\S]*?\*\//g, "").trim(),
      body: match[2]!,
    });
  }
  return out;
}

beforeEach(() => {
  calls = [];
  clearSuperfishCache();
  const storage = memoryStorage();
  Object.defineProperty(window, "localStorage", { value: storage, configurable: true });
  try { Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true }); } catch { /* window === globalThis */ }
  localStorage.clear();
  installFetch();
});

afterEach(() => {
  cleanup();
  clearRememberedViewTabs();
  resetLibraryStores();
  clearSuperfishCache();
  globalThis.fetch = originalFetch;
});

describe("R-51 右栏第 4 页签「会话模式」", () => {
  it("1) RAIL_TABS 仍为三项；渲染后恰有 4 个页签，第 4 个是 sfr-tab-mode 会话模式，旧入口清零", async () => {
    expect(RAIL_TABS.map(tab => tab.label)).toEqual(["项目资料", "提示词便签", "项目成果"]);
    expect(RAIL_TABS.map(tab => tab.key)).toEqual(["materials", "notes", "outcomes"]);
    const { container } = await renderRail();
    const tabs = Array.from(container.querySelectorAll(".sfr-tabs .sfr-tab")) as HTMLButtonElement[];
    expect(tabs).toHaveLength(4);
    expect(tabs.map(el => (el.textContent || "").replace(/\d+/g, ""))).toEqual(["项目资料", "提示词便签", "项目成果", "会话模式"]);
    const mode = tabs[3]!;
    expect(mode.tagName).toBe("BUTTON");
    expect(mode.className).toContain("sfr-tab");
    expect(mode.className).toContain("sfr-tab-mode");
    expect(mode.getAttribute("aria-pressed")).toBe("false");
    expect(mode.getAttribute("title") || "").toContain("运行方式");
    expect(mode.closest(".sfr-tabs")).toBeTruthy();
    expect(container.querySelectorAll(".sfr-tabs > *")).toHaveLength(4);
    // 前三个页签保留图标 DOM（由 CSS 隐藏，textContent 不变）。
    for (const tab of tabs.slice(0, 3)) {
      expect(tab.querySelector(".folio-die") || tab.querySelector("svg")).toBeTruthy();
    }
    expect(screen.queryByRole("button", { name: "会话接续" })).toBeNull();
    expect(container.querySelector(".sfr-link-entry")).toBeNull();
  });

  it("2) 默认不展开；点击会话模式后 aria-pressed=true，直接挂载真实 AgentLinkPanel 且核验说明默认收起，只 GET 不 POST", async () => {
    const { container } = await renderRail();
    const mode = screen.getByRole("button", { name: "会话模式" });
    expect(mode.getAttribute("aria-pressed")).toBe("false");
    expect(screen.queryByTestId("rail-mode-body")).toBeNull();
    expect(screen.queryByLabelText("智能体接续")).toBeNull();

    const before = calls.length;
    fireEvent.click(mode);
    expect(mode.getAttribute("aria-pressed")).toBe("true");
    const body = screen.getByTestId("rail-mode-body");
    expect(body.getAttribute("data-guide-open")).toBe("false");
    expect(body.parentElement).toBe(container.querySelector(".sfr-desk"));
    const panel = await screen.findByLabelText("智能体接续");
    expect(body.contains(panel)).toBe(true);
    await waitFor(() => expect(calls.slice(before).some(call => call.path.endsWith("/agent-links/catalog"))).toBe(true));
    expect(calls.slice(before).some(call => call.method === "POST")).toBe(false);
    // 原有三个页签在会话模式打开时都不再是按下态。
    const firstThree = Array.from(container.querySelectorAll(".sfr-tabs .sfr-tab")).slice(0, 3);
    for (const tab of firstThree) expect(tab.getAttribute("aria-pressed")).toBe("false");
  });

  it("3) 可滚动契约：.sfr-desk > .sfr-mode-body 直接子元素且规则同时具备 flex/min-height/overflow-y:auto，无 overflow:hidden", async () => {
    const rule = railPrint.match(/\.sfr-desk\s*>\s*\.sfr-mode-body\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(rule).toBeTruthy();
    expect(rule).toMatch(/flex:\s*1 1 auto/);
    expect(rule).toMatch(/min-height:\s*0(?:;|$)/);
    expect(rule).toMatch(/overflow-y:\s*auto/);
    expect(rule).not.toMatch(/(?:^|;)overflow(?:-y)?\s*:\s*hidden/);
    for (const r of rulesOf(railPrint)) {
      if (!/\.sfr-mode-body\b/.test(r.selector)) continue;
      expect(r.body).not.toMatch(/(?:^|;)overflow(?:-y)?\s*:\s*hidden/);
    }

    const { container } = await renderRail();
    fireEvent.click(screen.getByRole("button", { name: "会话模式" }));
    const body = screen.getByTestId("rail-mode-body");
    const desk = container.querySelector(".sfr-desk") as HTMLElement;
    expect(desk).toBeTruthy();
    expect(body.parentElement).toBe(desk);
    expect(Array.from(desk.children).includes(body)).toBe(true);
    expect(body.className).toBe("sfr-mode-body");
  });

  it("4) 作用域隔离：railPrint 中所有 .sfal-panel/.sfal-head/.sfal-card 选择器都带 .sfr-mode-body 前缀，无裸全局覆盖", () => {
    const scoped = rulesOf(railPrint).filter(rule => /\.sfal-(?:panel|head|card)\b/.test(rule.selector));
    expect(scoped.length).toBeGreaterThan(0);
    for (const rule of scoped) {
      for (const part of rule.selector.split(",")) {
        expect(part).toContain(".sfr-mode-body");
      }
    }
    // 面板关键瘦身规则确实存在且限定范围。
    expect(railPrint).toContain(".sfr-desk .sfr-mode-body .sfal-panel{gap:8px;padding:0 2px 4px}");
    expect(railPrint).toContain(".sfr-desk .sfr-mode-body .sfal-head h3{display:none}");
    expect(railPrint).toContain(".sfr-desk .sfr-mode-body .sfal-card{padding:10px;gap:8px}");
  });

  it("5) 核验说明折叠开关：aria-expanded 与 data-guide-open 同步翻转，收起规则精确命中第 2 段 sfal-hint", async () => {
    const { container } = await renderRail();
    fireEvent.click(screen.getByRole("button", { name: "会话模式" }));
    await screen.findByLabelText("智能体接续");
    const body = screen.getByTestId("rail-mode-body");
    const toggle = body.querySelector(".sfr-mode-guide-toggle") as HTMLButtonElement;
    expect(toggle).toBeTruthy();
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.textContent).toContain("核验说明");
    expect(body.getAttribute("data-guide-open")).toBe("false");
    const hints = body.querySelectorAll(".sfal-head p.sfal-hint");
    expect(hints.length).toBeGreaterThanOrEqual(2);
    expect(hints[1]!.textContent).toContain("外部接续需要先显式探测");

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(body.getAttribute("data-guide-open")).toBe("true");

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(body.getAttribute("data-guide-open")).toBe("false");
    expect(railPrint).toContain('.sfr-desk .sfr-mode-body[data-guide-open="false"] .sfal-head p.sfal-hint:nth-of-type(2){display:none}');
  });

  it("6) 页签互斥：会话模式打开时点提示词便签，模式面板卸载、会话模式 aria-pressed 复位、便签页正常显示", async () => {
    const { container } = await renderRail();
    const mode = screen.getByRole("button", { name: "会话模式" });
    fireEvent.click(mode);
    expect(screen.getByTestId("rail-mode-body")).toBeTruthy();
    expect(mode.getAttribute("aria-pressed")).toBe("true");

    const notesTab = screen.getByRole("button", { name: /^提示词便签/ });
    fireEvent.click(notesTab);
    expect(screen.queryByTestId("rail-mode-body")).toBeNull();
    expect(screen.queryByLabelText("智能体接续")).toBeNull();
    expect(mode.getAttribute("aria-pressed")).toBe("false");
    expect(notesTab.getAttribute("aria-pressed")).toBe("true");
    expect(container.querySelector(".sfr-desk [data-testid='notes-composer-toggle']") || container.querySelector("[data-testid='notes-composer-toggle']")).toBeTruthy();
    expect(screen.getByLabelText("搜索提示词")).toBeTruthy();
  });

  it("7) 资料轻工具行：提示词收进 ⋯ 菜单且唯一；菜单可展开/关闭、打开不发 POST；小眼睛/筛选/管理/新增交互不回归", async () => {
    const { container } = await renderRail();
    const toolbar = container.querySelector(".sfr-materials-toolbar") as HTMLElement;
    expect(toolbar).toBeTruthy();
    expect(toolbar.className).toContain("sfr-row");
    expect(toolbar.className).toContain("sfr-find");
    expect(toolbar.style.position).toBe("relative");
    expect(toolbar.style.flexWrap).toBe("nowrap");

    const guide = container.querySelector(".sfr-materials-guide") as HTMLButtonElement | null;
    expect(guide).toBeTruthy();
    expect(guide!.textContent).toBe("提示词");
    expect(guide!.closest(".sfr-more-menu")).toBeTruthy();
    expect(Array.from(toolbar.children).some(child => child.matches("button.sfr-materials-guide"))).toBe(false);
    expect(container.querySelectorAll(".sfr-materials-guide")).toHaveLength(1);

    const moreMenu = container.querySelector("details.sfr-more-menu") as HTMLDetailsElement;
    expect(moreMenu).toBeTruthy();
    expect(moreMenu.open).toBe(false);
    expect(moreMenu.parentElement).toBe(toolbar);
    const summary = moreMenu.querySelector("summary") as HTMLElement;
    expect(summary).toBeTruthy();
    expect(summary.getAttribute("aria-label")).toBe("更多资料操作");
    expect(summary.textContent).toBe("⋯");
    expect(within(moreMenu).getByRole("button", { name: "提示词", hidden: true })).toBe(guide);
    expect(moreMenu.querySelector(".sfr-materials-more-list")?.getAttribute("role")).toBe("group");
    expect(moreMenu.querySelector(".sfr-materials-more-list")?.getAttribute("aria-label")).toBe("更多资料操作列表");

    // 打开菜单本身只是本地 DOM 展开，不发任何 POST。
    const postsBefore = calls.filter(call => call.method === "POST").length;
    fireEvent.click(summary);
    expect(moreMenu.open).toBe(true);
    expect(calls.filter(call => call.method === "POST").length).toBe(postsBefore);
    fireEvent.click(guide!);
    expect(moreMenu.open).toBe(false);
    // IN-018：教程结果走独立浮层（不再插入列表流）；本用例未挂宿主草稿写入器，如实以失败提示保留复制/重试入口。
    expect(await screen.findByText(/当前环境暂不支持直接写入输入框草稿/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "复制提示词" })).toBeTruthy();
    expect(calls.filter(call => call.method === "POST").length).toBe(postsBefore);

    // 小眼睛：无内联样式尺寸，点击隐藏条目正文、再点恢复。
    const eye = screen.getByTestId("materials-eye-toggle") as HTMLButtonElement;
    expect(eye.parentElement).toBe(toolbar);
    expect(eye.style.minWidth).toBe("");
    expect(eye.style.minHeight).toBe("");
    expect(eye.getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByText("D:\\docs\\spec.md")).toBeTruthy();
    fireEvent.click(eye);
    expect(eye.getAttribute("aria-pressed")).toBe("true");
    expect(screen.queryByText("D:\\docs\\spec.md")).toBeNull();
    fireEvent.click(eye);
    expect(eye.getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByText("D:\\docs\\spec.md")).toBeTruthy();

    // 筛选：点击摘要展开、再次点击同一摘要收起。
    const filterSummary = screen.getByLabelText("筛选项目资料");
    const filterDetails = filterSummary.closest("details") as HTMLDetailsElement;
    expect(filterDetails.open).toBe(false);
    fireEvent.click(filterSummary);
    expect(filterDetails.open).toBe(true);
    expect(filterDetails.querySelector(".sfr-filter-options")).toBeTruthy();
    expect(filterDetails.querySelector(".sfr-filter-options")?.style.top).toBe("calc(100% + 4px)");
    fireEvent.click(filterSummary);
    expect(filterDetails.open).toBe(false);

    // 管理、新增入口仍在。
    expect(screen.getByRole("button", { name: "打开完整资料管理台" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "新增资料" })).toBeTruthy();
  });

  it("8) 字号与文案静态门禁：railPrint/styles 所有 font-size >=15px；railPrint 无 sfr-link-entry；view.tsx 会话接续文案清零", () => {
    const railPrintSource = readFileSync(join(ROOT, "src/client/sidebar-rail/railPrint.ts"), "utf8");
    const stylesSource = readFileSync(join(ROOT, "src/client/sidebar-rail/styles.ts"), "utf8");
    const viewSource = readFileSync(join(ROOT, "src/client/sidebar-rail/view.tsx"), "utf8");
    for (const [name, source] of [["railPrint.ts", railPrintSource], ["styles.ts", stylesSource]] as const) {
      const sizes = Array.from(source.matchAll(/font-size\s*:\s*(\d+(?:\.\d+)?)px/g)).map(match => Number(match[1]));
      expect(sizes.length, `${name} 应至少声明若干显式字号`).toBeGreaterThan(0);
      for (const size of sizes) expect(size, `${name} 存在 <15px 字号`).toBeGreaterThanOrEqual(15);
    }
    expect(railPrintSource).not.toContain("sfr-link-entry");
    expect(railPrintSource).not.toContain("会话接续");
    expect(viewSource).not.toContain("会话接续");
    expect(viewSource).toContain("会话模式");
    expect(viewSource).not.toContain("sfr-link-entry");
    // 四页签网格与文字页签契约在静态 CSS 中锁定。
    expect(railPrintSource).toContain("grid-template-columns:1fr 1.2fr 1fr 1fr");
    expect(railPrintSource).toContain(".sfr-desk .sfr-tab .folio-die, .sfr-desk .sfr-tab svg{display:none}");
    // 全局拼装：railPrint 仍被拼进共享样式（模式容器规则在整份样式中可见）。
    expect(sidebarRailCss).toContain(".sfr-desk > .sfr-mode-body{flex:1 1 auto;min-height:0");
  });
});
