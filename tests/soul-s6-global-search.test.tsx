// @vitest-environment jsdom
/**
 * soul-s6: shell-level global search palette (`GlobalSearchDialog` + `useGlobalSearchHotkey`).
 * Exercises real `fetchSuperfish` transport with a stubbed global `fetch` (real URLs,
 * real envelopes), a real `NavigatorProvider` + spy navigator, and the real `SfDialog`.
 */
import { act, cleanup, configure, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { GlobalSearchDialog, useGlobalSearchHotkey } from "../src/client/components/global-search/index.ts";
import { SfDialog } from "../src/client/components/ui/SfDialog.tsx";
import {
  NavigatorProvider,
  type SuperfishNavigator,
} from "../src/client/platform/navigator.ts";
import type { FunctionBriefDto, FunctionDetailDto, SearchHitDto } from "../src/client/api.ts";

// Async preload/search assertions can take several seconds under parallel test load.
// Keep every findBy*/waitFor default generous; explicit per-call timeouts still win.
configure({ asyncUtilTimeout: 8000 });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.querySelectorAll("[data-sf-portal-root]").forEach((el) => el.remove());
});

// ── fixtures ───────────────────────────────────────────────────────────────────

const PROJECTS = [
  {
    projectId: "proj-01",
    key: "morning",
    name: "晨光短片",
    status: "active",
    progress: {
      state: "in_progress",
      label: "推进中 · 3/6",
      fraction: 0.5,
      totalLeaves: 6,
      doneLeaves: 3,
      activeLeaves: 1,
      blockedLeaves: 0,
    },
  },
];

const BOTS = [
  { botId: "bot-9", name: "云杉", status: "active", isFlagship: true, kind: "agent" },
  { botId: "bot-old", name: "老张", status: "retired", isFlagship: false, kind: "agent" },
];

function brief(overrides: Partial<FunctionBriefDto> = {}): FunctionBriefDto {
  return {
    functionId: "fn-1",
    slug: "cover-review",
    name: "封面审校",
    summary: "检查封面文字是否清晰好读",
    level: "L2",
    status: "published",
    revision: 2,
    failureStreak: 0,
    stepCount: 2,
    caseCount: 1,
    mountedBotCount: 1,
    totalMountedEver: 1,
    unmountCount: 0,
    executionCount: 0,
    successCount: 0,
    updatedAt: "2026-12-20T00:00:00.000Z",
    ...overrides,
  };
}

const FUNCTIONS: FunctionBriefDto[] = [
  brief(),
  brief({
    functionId: "fn-orphan",
    slug: "orphan-draft",
    name: "零散草稿",
    summary: "还没绑定伙伴的草稿职能",
    level: "L1",
    status: "draft",
    revision: 1,
    stepCount: 0,
    caseCount: 0,
    mountedBotCount: 0,
    totalMountedEver: 0,
  }),
];

function detail(overrides: Partial<FunctionDetailDto> = {}): FunctionDetailDto {
  return {
    functionId: "fn-1",
    slug: "cover-review",
    name: "封面审校",
    summary: "检查封面文字是否清晰好读",
    level: "L2",
    status: "published",
    revision: 2,
    currentRevisionId: "rev-1",
    covers: [],
    doesNotCover: [],
    skillRef: null,
    originRoleKey: null,
    ownerBotId: null,
    failureStreak: 0,
    blockedReason: null,
    body: "检查对比度。",
    steps: [],
    cases: [],
    mountedBots: [{ botId: "bot-9", name: "云杉", isFlagship: true }],
    revisions: [],
    updatedAt: "2026-12-20T00:00:00.000Z",
    ...overrides,
  };
}

const HITS_SUBTITLE: SearchHitDto[] = [
  {
    source: "memory",
    authoritative: true,
    id: "mem-42",
    title: "字幕节奏偏好",
    snippet: "字幕每行不超过 14 个字，关键句才加粗。",
    scopeLabel: "全局记忆",
    aiVisible: true,
    score: 1,
    provenanceKind: "memory",
  },
  {
    source: "vault",
    authoritative: true,
    id: "doc-123",
    title: "封面规范手册",
    snippet: "字幕与主标题需要拉开明暗对比。",
    scopeLabel: "知识库",
    aiVisible: true,
    score: 0.9,
    provenanceKind: "vault_doc",
  },
  {
    source: "corpus",
    authoritative: false,
    id: "8848",
    title: "关于字幕的讨论",
    snippet: "上次我们说到字幕的断行与节奏。",
    scopeLabel: "桌面会话",
    aiVisible: true,
    score: 0.8,
    provenanceKind: "corpus_segment",
  },
];

const LIBRARY_HITS = [
  { id: "lib-7", projectKey: "morning", title: "字体授权清单", location: "资料库 / 法务", projectName: "晨光短片" },
];

// ── fetch stub ─────────────────────────────────────────────────────────────────

function ok(data: unknown): Response {
  return new Response(JSON.stringify({ ok: true, data }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function fail(code: string, message: string, status = 500): Response {
  return new Response(JSON.stringify({ ok: false, data: null, error: { code, message } }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

interface CallRecord {
  readonly url: string;
  readonly method: string;
  readonly signal: AbortSignal | null | undefined;
}

type FetchHandler = (url: URL, init?: RequestInit) => Response | Promise<Response> | undefined;

function installFetch(handler?: FetchHandler): { fetchMock: ReturnType<typeof vi.fn>; calls: CallRecord[] } {
  const calls: CallRecord[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    calls.push({ url: raw, method: (init?.method ?? "GET").toUpperCase(), signal: init?.signal });
    const url = new URL(raw, "http://localhost");
    const custom = handler?.(url, init);
    if (custom !== undefined) return custom;
    const path = url.pathname;
    const q = url.searchParams.get("q") ?? "";
    if (path === "/superfish/api/projects") return ok(PROJECTS);
    if (path === "/superfish/api/bots") return ok(BOTS);
    if (path === "/superfish/api/functions") return ok(FUNCTIONS);
    if (path === "/superfish/api/functions/fn-1") return ok(detail());
    if (path === "/superfish/api/functions/fn-orphan") {
      return ok(detail({
        functionId: "fn-orphan",
        slug: "orphan-draft",
        name: "零散草稿",
        summary: "还没绑定伙伴的草稿职能",
        status: "draft",
        mountedBots: [],
      }));
    }
    if (path === "/superfish/api/search") {
      if (q === "会话测试") {
        const liveHits: SearchHitDto[] = [{
          source: "live_session",
          authoritative: true,
          id: "sess-77",
          title: "上次讨论的会话",
          snippet: "会话里提到字幕节奏与断行。",
          scopeLabel: "实时会话",
          aiVisible: true,
          score: 1,
          provenanceKind: "live_session",
        }];
        return ok({
          query: q,
          total: liveHits.length,
          hits: liveHits,
          countsBySource: { memory: 0, vault: 0, corpus: 0, liveSession: liveHits.length },
        });
      }
      const hits = q === "字幕" ? HITS_SUBTITLE : [];
      return ok({
        query: q,
        total: hits.length,
        hits,
        countsBySource: {
          memory: hits.filter((h) => h.source === "memory").length,
          vault: hits.filter((h) => h.source === "vault").length,
          corpus: hits.filter((h) => h.source === "corpus").length,
          liveSession: 0,
        },
      });
    }
    if (path === "/superfish/api/library/search") {
      return ok(q === "字幕" ? LIBRARY_HITS : []);
    }
    return fail("NOT_FOUND", `未模拟的接口：${path}`, 404);
  });
  vi.stubGlobal("fetch", fetchMock);
  return { fetchMock, calls };
}

function makeNavigator(): SuperfishNavigator & { navigate: ReturnType<typeof vi.fn> } {
  return {
    navigate: vi.fn(),
    onNavigate: vi.fn(() => () => {}),
  } as unknown as SuperfishNavigator & { navigate: ReturnType<typeof vi.fn> };
}

function renderDialog(options?: {
  readonly nav?: SuperfishNavigator & { navigate: ReturnType<typeof vi.fn> };
  readonly onClose?: ReturnType<typeof vi.fn>;
  readonly onOpenCorpusSearch?: ReturnType<typeof vi.fn>;
  readonly withCorpusCallback?: boolean;
}) {
  const nav = options?.nav ?? makeNavigator();
  const onClose = options?.onClose ?? vi.fn();
  const withCallback = options?.withCorpusCallback !== false;
  const onOpenCorpusSearch = options?.onOpenCorpusSearch ?? vi.fn();
  const ui = (
    <NavigatorProvider value={nav}>
      <GlobalSearchDialog
        open
        onClose={onClose}
        onOpenCorpusSearch={withCallback ? onOpenCorpusSearch : undefined}
      />
    </NavigatorProvider>
  );
  const result = render(ui);
  return { ...result, nav, onClose, onOpenCorpusSearch };
}

// ── hotkey hook ────────────────────────────────────────────────────────────────

describe("useGlobalSearchHotkey", () => {
  it("Ctrl/Cmd+K 触发并 preventDefault；普通 k 与其它组合不拦；enabled=false、卸载后不触发", () => {
    const onOpen = vi.fn();
    function Probe({ enabled }: { enabled?: boolean }) {
      useGlobalSearchHotkey(onOpen, enabled);
      return <input aria-label="测试输入框" />;
    }
    const { rerender, unmount } = render(<Probe enabled />);
    const input = screen.getByLabelText("测试输入框") as HTMLInputElement;
    const press = (target: EventTarget, init: KeyboardEventInit) => {
      const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
      act(() => {
        target.dispatchEvent(event);
      });
      return event;
    };

    const ctrlK = press(window, { key: "k", ctrlKey: true });
    expect(ctrlK.defaultPrevented).toBe(true);
    expect(onOpen).toHaveBeenCalledTimes(1);

    press(window, { key: "K", metaKey: true });
    expect(onOpen).toHaveBeenCalledTimes(2);

    const plain = press(input, { key: "k" });
    expect(plain.defaultPrevented).toBe(false);
    expect(onOpen).toHaveBeenCalledTimes(2);

    press(input, { key: "c", ctrlKey: true });
    expect(onOpen).toHaveBeenCalledTimes(2);

    press(input, { key: "k", ctrlKey: true });
    expect(onOpen).toHaveBeenCalledTimes(3);

    rerender(<Probe enabled={false} />);
    press(window, { key: "k", ctrlKey: true });
    expect(onOpen).toHaveBeenCalledTimes(3);

    rerender(<Probe enabled />);
    press(window, { key: "k", ctrlKey: true });
    expect(onOpen).toHaveBeenCalledTimes(4);

    unmount();
    press(window, { key: "k", ctrlKey: true });
    expect(onOpen).toHaveBeenCalledTimes(4);
  });
});

// ── dialog data flow ──────────────────────────────────────────────────────────

describe("GlobalSearchDialog · 数据源与真对象直达", () => {
  it("open=false 零请求、不渲染弹窗", async () => {
    const { fetchMock } = installFetch();
    const nav = makeNavigator();
    render(
      <NavigatorProvider value={nav}>
        <GlobalSearchDialog open={false} onClose={vi.fn()} />
      </NavigatorProvider>,
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("打开后预拉三张轻量列表；多源结果展示并可分别打开真实对象", async () => {
    const { calls } = installFetch();
    const { nav, onClose, onOpenCorpusSearch } = renderDialog();
    await screen.findByText(/已就绪：1 个现场 · 1 位伙伴 · 2 项职能/);

    const urls = calls.map((call) => call.url);
    expect(urls).toEqual(expect.arrayContaining([
      "/superfish/api/projects",
      "/superfish/api/bots",
      "/superfish/api/functions",
    ]));
    expect(urls.some((url) => url.startsWith("/superfish/api/search?"))).toBe(false);

    const input = screen.getByRole("combobox", { name: "全局搜索" });
    fireEvent.change(input, { target: { value: "字幕" } });
    await screen.findByRole("option", { name: /字幕节奏偏好/ });
    await screen.findByRole("option", { name: /封面规范手册/ });
    await screen.findByRole("option", { name: /关于字幕的讨论/ });
    await screen.findByRole("option", { name: /字体授权清单/ });

    expect(calls.some((call) => call.url === "/superfish/api/search?q=%E5%AD%97%E5%B9%95&includeCorpus=1&limit=20")).toBe(true);
    expect(calls.some((call) => call.url === "/superfish/api/library/search?q=%E5%AD%97%E5%B9%95")).toBe(true);

    // 记忆
    fireEvent.click(screen.getByRole("option", { name: /字幕节奏偏好/ }));
    expect(nav.navigate).toHaveBeenLastCalledWith({ type: "memory", entryId: "mem-42" });
    expect(onClose).toHaveBeenCalledTimes(1);

    // 文档
    fireEvent.click(screen.getByRole("option", { name: /封面规范手册/ }));
    expect(nav.navigate).toHaveBeenLastCalledWith({ type: "vault-doc", docId: "doc-123" });
    expect(onClose).toHaveBeenCalledTimes(2);

    // 原话语料 → 回调带原关键词
    nav.navigate.mockClear();
    fireEvent.click(screen.getByRole("option", { name: /关于字幕的讨论/ }));
    expect(onOpenCorpusSearch).toHaveBeenCalledWith("字幕");
    expect(nav.navigate).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(3);

    // 项目资料 → 所属现场「项目资料」
    fireEvent.click(screen.getByRole("option", { name: /字体授权清单/ }));
    expect(nav.navigate).toHaveBeenLastCalledWith({ type: "project", key: "morning", view: "materials" });
    expect(onClose).toHaveBeenCalledTimes(4);

    // 伙伴（仅 active；退役伙伴不出现在可搜索列表）
    nav.navigate.mockClear();
    fireEvent.change(input, { target: { value: "云杉" } });
    const botOption = await screen.findByRole("option", { name: /云杉/ });
    fireEvent.click(botOption);
    expect(nav.navigate).toHaveBeenLastCalledWith({ type: "bot", botId: "bot-9" });

    fireEvent.change(input, { target: { value: "老张" } });
    await screen.findByText(/没有找到与「老张」相关的内容/);
    expect(screen.queryByRole("option", { name: /老张/ })).toBeNull();

    // 现场项目
    nav.navigate.mockClear();
    fireEvent.change(input, { target: { value: "晨光" } });
    const projectOption = await screen.findByRole("option", { name: /晨光短片/ });
    fireEvent.click(projectOption);
    expect(nav.navigate).toHaveBeenLastCalledWith({ type: "project", key: "proj-01", view: "results" });
  });

  it("键盘 ArrowDown/ArrowUp + Enter 打开高亮项，输入框保持 aria-activedescendant", async () => {
    installFetch();
    const { nav, onClose } = renderDialog();
    await screen.findByText(/已就绪/);
    const input = screen.getByRole("combobox", { name: "全局搜索" });
    input.focus();
    fireEvent.change(input, { target: { value: "字幕" } });
    await screen.findByRole("option", { name: /字幕节奏偏好/ });
    await screen.findByRole("option", { name: /关于字幕的讨论/ });

    // default active = first (memory); ArrowDown → second (vault doc)
    expect(input.getAttribute("aria-activedescendant")).toBe("sf-gsearch-opt-0");
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(input.getAttribute("aria-activedescendant")).toBe("sf-gsearch-opt-1");
    expect(screen.getByRole("option", { name: /封面规范手册/ }).getAttribute("aria-selected")).toBe("true");

    fireEvent.keyDown(input, { key: "ArrowUp" });
    expect(input.getAttribute("aria-activedescendant")).toBe("sf-gsearch-opt-0");
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(nav.navigate).toHaveBeenLastCalledWith({ type: "vault-doc", docId: "doc-123" });
    expect(onClose).toHaveBeenCalledTimes(1);

    // wrap-around: ArrowUp from first → last
    expect(screen.getByRole("option", { name: /字体授权清单/ })).toBeTruthy();
    fireEvent.keyDown(input, { key: "ArrowUp" });
    expect(input.getAttribute("aria-activedescendant")).toBe("sf-gsearch-opt-0");
    fireEvent.keyDown(input, { key: "ArrowUp" });
    expect(input.getAttribute("aria-activedescendant")).toBe("sf-gsearch-opt-3");
    expect(document.activeElement).toBe(input);
  });

  it("未传 onOpenCorpusSearch 时语料条目降级到书房检索并标注提示", async () => {
    installFetch();
    const { nav, onClose } = renderDialog({ withCorpusCallback: false });
    await screen.findByText(/已就绪/);
    const input = screen.getByRole("combobox", { name: "全局搜索" });
    fireEvent.change(input, { target: { value: "字幕" } });
    const corpusOption = await screen.findByRole("option", { name: /关于字幕的讨论/ });
    expect(screen.getByText(/点击后在书房检索/)).toBeTruthy();
    fireEvent.click(corpusOption);
    expect(nav.navigate).toHaveBeenLastCalledWith({ type: "library-shelf", segment: "docs", q: "字幕" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("职能结果点击前补 detail 取 botId，并跳到 bot 详情·职能库", async () => {
    const { calls } = installFetch();
    const { nav, onClose } = renderDialog();
    await screen.findByText(/已就绪/);
    const input = screen.getByRole("combobox", { name: "全局搜索" });
    fireEvent.change(input, { target: { value: "封面审校" } });
    const option = await screen.findByRole("option", { name: /封面审校/ });
    await waitFor(() => {
      expect(calls.some((call) => call.url === "/superfish/api/functions/fn-1")).toBe(true);
    });
    fireEvent.click(option);
    await waitFor(() => {
      expect(nav.navigate).toHaveBeenCalledWith({ type: "bot", botId: "bot-9", tab: "functions", functionId: "fn-1" });
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("职能找不到所属伙伴时如实提示且不乱跳转", async () => {
    installFetch();
    const { nav, onClose } = renderDialog();
    await screen.findByText(/已就绪/);
    const input = screen.getByRole("combobox", { name: "全局搜索" });
    fireEvent.change(input, { target: { value: "零散草稿" } });
    const option = await screen.findByRole("option", { name: /零散草稿/ });
    fireEvent.click(option);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("该职能暂未关联到具体伙伴");
    expect(nav.navigate).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("live_session 命中归入「会话」分组，优先调用 onOpenSession(sessionId) 且不跳书房", async () => {
    installFetch();
    const nav = makeNavigator();
    const onClose = vi.fn();
    const onOpenSession = vi.fn();
    const onOpenCorpusSearch = vi.fn();
    render(
      <NavigatorProvider value={nav}>
        <GlobalSearchDialog
          open
          onClose={onClose}
          onOpenSession={onOpenSession}
          onOpenCorpusSearch={onOpenCorpusSearch}
        />
      </NavigatorProvider>,
    );
    await screen.findByText(/已就绪/);
    const input = screen.getByRole("combobox", { name: "全局搜索" });
    fireEvent.change(input, { target: { value: "会话测试" } });
    const option = await screen.findByRole("option", { name: /上次讨论的会话/ });
    expect(document.getElementById("sf-gsearch-group-session")?.textContent).toContain("会话");
    expect(document.getElementById("sf-gsearch-group-corpus")).toBeNull();
    fireEvent.click(option);
    expect(onOpenSession).toHaveBeenCalledTimes(1);
    expect(onOpenSession).toHaveBeenCalledWith("sess-77");
    expect(onOpenCorpusSearch).not.toHaveBeenCalled();
    expect(nav.navigate).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("未传 onOpenSession 时会话条目回退 navigate({type:'session', sessionId})", async () => {
    installFetch();
    const { nav, onClose, onOpenCorpusSearch } = renderDialog();
    await screen.findByText(/已就绪/);
    const input = screen.getByRole("combobox", { name: "全局搜索" });
    fireEvent.change(input, { target: { value: "会话测试" } });
    const option = await screen.findByRole("option", { name: /上次讨论的会话/ });
    expect(document.getElementById("sf-gsearch-group-session")).toBeTruthy();
    fireEvent.click(option);
    expect(nav.navigate).toHaveBeenCalledWith({ type: "session", sessionId: "sess-77" });
    expect(onOpenCorpusSearch).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

// ── errors, retry, debounce/abort ─────────────────────────────────────────────

describe("GlobalSearchDialog · 错误与请求竞态", () => {
  it("搜索接口 500 显示 role=alert 与重试，不假报无结果；重试成功恢复结果", async () => {
    let failSearch = true;
    const { calls } = installFetch((url) => {
      if (url.pathname === "/superfish/api/search" && failSearch) {
        return fail("SEARCH_FAILED", "检索索引暂时不可用", 500);
      }
      return undefined;
    });
    const { nav } = renderDialog();
    await screen.findByText(/已就绪/);
    const input = screen.getByRole("combobox", { name: "全局搜索" });
    fireEvent.change(input, { target: { value: "字幕" } });

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("检索索引暂时不可用");
    expect(screen.queryByText(/没有找到与/)).toBeNull();

    const searchCallsBefore = calls.filter((call) => call.url.startsWith("/superfish/api/search?")).length;
    failSearch = false;
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await screen.findByRole("option", { name: /字幕节奏偏好/ });
    expect(screen.queryByRole("alert")).toBeNull();
    const searchCallsAfter = calls.filter((call) => call.url.startsWith("/superfish/api/search?")).length;
    expect(searchCallsAfter).toBeGreaterThan(searchCallsBefore);
    expect(nav.navigate).not.toHaveBeenCalled();
  });

  it("预拉列表 500 也显示 role=alert，不显示已就绪统计；重试后恢复", async () => {
    let failProjects = true;
    installFetch((url) => {
      if (url.pathname === "/superfish/api/projects" && failProjects) {
        return fail("PROJECT_LIST_FAILED", "现场列表暂不可用", 500);
      }
      return undefined;
    });
    renderDialog();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("现场列表暂不可用");
    expect(screen.queryByText(/已就绪：/)).toBeNull();
    failProjects = false;
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await screen.findByText(/已就绪：1 个现场/);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("200ms 防抖 + AbortController 取消旧请求，慢旧响应不覆盖新结果", async () => {
    interface Pending {
      readonly url: string;
      readonly signal: AbortSignal | null | undefined;
      readonly resolve: (response: Response) => void;
    }
    const pending: Pending[] = [];
    installFetch((url, init) => {
      if (url.pathname === "/superfish/api/search") {
        return new Promise<Response>((resolve) => {
          pending.push({ url: url.toString(), signal: init?.signal ?? null, resolve });
        });
      }
      if (url.pathname === "/superfish/api/library/search") return ok([]);
      return undefined;
    });
    const { nav } = renderDialog();
    await screen.findByText(/已就绪/);
    const input = screen.getByRole("combobox", { name: "全局搜索" });

    fireEvent.change(input, { target: { value: "甲" } });
    await waitFor(() => expect(pending.length).toBe(1), { timeout: 1500 });
    expect(pending[0]!.signal?.aborted).toBe(false);

    fireEvent.change(input, { target: { value: "甲乙" } });
    await waitFor(() => expect(pending.length).toBe(2), { timeout: 1500 });
    expect(pending[0]!.signal?.aborted).toBe(true);
    expect(pending[1]!.signal?.aborted).toBe(false);

    const hit = (id: string, title: string): SearchHitDto => ({
      source: "memory",
      authoritative: true,
      id,
      title,
      snippet: "命中内容",
      scopeLabel: "全局记忆",
      aiVisible: true,
      score: 1,
      provenanceKind: "memory",
    });
    const envelope = (query: string, title: string, id: string) => ok({
      query,
      total: 1,
      hits: [hit(id, title)],
      countsBySource: { memory: 1, vault: 0, corpus: 0, liveSession: 0 },
    });

    await act(async () => {
      pending[1]!.resolve(envelope("甲乙", "新结果-甲乙", "mem-new"));
    });
    await screen.findByRole("option", { name: /新结果-甲乙/ });

    // Even if the older request ignores abort and resolves later, it must not overwrite.
    await act(async () => {
      pending[0]!.resolve(envelope("甲", "旧结果-甲", "mem-old"));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.queryByRole("option", { name: /旧结果-甲/ })).toBeNull();
    expect(screen.getByRole("option", { name: /新结果-甲乙/ })).toBeTruthy();
    expect(nav.navigate).not.toHaveBeenCalled();
  });
});

// ── dialog safety: Escape, focus return, Tab trap ─────────────────────────────

describe("GlobalSearchDialog · 窗控安全底座与焦点", () => {
  it("Esc 关闭并将焦点归还触发按钮；Tab/Shift+Tab 圈定在弹窗内", async () => {
    installFetch();
    function Host() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>打开搜索</button>
          <GlobalSearchDialog open={open} onClose={() => setOpen(false)} />
        </>
      );
    }
    render(<Host />);
    const trigger = screen.getByRole("button", { name: "打开搜索" });
    trigger.focus();
    fireEvent.click(trigger);

    const input = await screen.findByRole("combobox", { name: "全局搜索" });
    await waitFor(() => expect(document.activeElement).toBe(input));
    const dialog = screen.getByRole("dialog");
    expect(dialog.getAttribute("aria-modal")).toBe("true");

    // Tab / Shift+Tab stay inside the dialog panel.
    const panel = input.closest('[role="dialog"]') as HTMLElement;
    const focusables = Array.from(
      panel.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled])'),
    );
    expect(focusables.length).toBeGreaterThanOrEqual(2);
    const first = focusables[0]!;
    const last = focusables[focusables.length - 1]!;
    last.focus();
    fireEvent.keyDown(last, { key: "Tab" });
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(first, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(last);

    // Escape closes the top dialog through the shared overlay stack.
    fireEvent.keyDown(window, { key: "Escape", bubbles: true, cancelable: true });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("叠层时非栈顶不抢 Tab 焦点；单独打开时边界 Tab 仅回绕一步", async () => {
    installFetch();
    render(
      <>
        <GlobalSearchDialog open onClose={vi.fn()} />
        <SfDialog open title="上层弹窗" onClose={vi.fn()}>
          <button type="button">上层按钮</button>
        </SfDialog>
      </>,
    );
    await screen.findByRole("combobox", { name: "全局搜索" });
    const upperButton = await screen.findByRole("button", { name: "上层按钮" });
    upperButton.focus();
    expect(document.activeElement).toBe(upperButton);
    fireEvent.keyDown(upperButton, { key: "Tab" });
    expect(document.activeElement).toBe(upperButton);
    fireEvent.keyDown(upperButton, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(upperButton);
  });
});

// ── static guards ─────────────────────────────────────────────────────────────

describe("soul-s6 静态守卫", () => {
  const root = process.cwd();
  const dirs = ["src/client/components/global-search", "src/client/components/governance"];

  it("源码零 color-mix / <small> / 您 / 工作线，CSS 字号全部 ≥15px", () => {
    const files = dirs.flatMap((dir) =>
      readdirSync(join(root, dir))
        .filter((name) => /\.(ts|tsx)$/.test(name))
        .map((name) => join(root, dir, name)),
    );
    expect(files.length).toBeGreaterThanOrEqual(10);
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      expect(text, file).not.toContain("color-mix(");
      expect(text, file).not.toContain("<small");
      expect(text, file).not.toContain("您");
      expect(text, file).not.toContain("工作线");
      const sizes = Array.from(text.matchAll(/font-size:\s*(\d+(?:\.\d+)?)px/g)).map((match) => Number(match[1]));
      for (const size of sizes) {
        expect(size, `${file} 出现 ${size}px 字号`).toBeGreaterThanOrEqual(15);
      }
    }
  });

  it("导出签名与关键约束保持", () => {
    const gsIndex = readFileSync(join(root, "src/client/components/global-search/index.ts"), "utf8");
    expect(gsIndex).toContain("GlobalSearchDialog");
    expect(gsIndex).toContain("useGlobalSearchHotkey");

    const dialog = readFileSync(join(root, "src/client/components/global-search/GlobalSearchDialog.tsx"), "utf8");
    expect(dialog).toMatch(/export interface GlobalSearchDialogProps \{[\s\S]*readonly open: boolean;[\s\S]*readonly onClose: \(\) => void;[\s\S]*readonly onOpenSession\?: \(sessionIdOrUid: string\) => void;[\s\S]*readonly onOpenCorpusSearch\?: \(query: string\) => void;/);

    const hook = readFileSync(join(root, "src/client/components/global-search/useGlobalSearchHotkey.ts"), "utf8");
    expect(hook).toContain("export function useGlobalSearchHotkey(onOpen: () => void, enabled?: boolean): void");

    const policy = readFileSync(join(root, "src/client/components/governance/PolicySettingsPanel.tsx"), "utf8");
    expect(policy).toMatch(/export interface PolicySettingsPanelProps \{[\s\S]*readonly className\?: string;[\s\S]*readonly botId\?: string;/);
    expect(policy).toContain("export function PolicySettingsPanel");
    expect(policy).not.toContain("BotPolicyPanel.tsx");
    expect(policy).toContain("PoliciesSection");

    const cred = readFileSync(join(root, "src/client/components/governance/CredentialSettingsPanel.tsx"), "utf8");
    expect(cred).toContain("CredentialLibrary");
    expect(cred).toContain('id="credential-library"');
    expect(cred).toContain("export function CredentialSettingsPanel(props: CredentialSettingsPanelProps)");
  });
});
