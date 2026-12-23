// @vitest-environment jsdom
/**
 * Phase II P2 — owner "对话摘要" sheet (jsdom evidence).
 *
 * These tests mount the real Home / ThreadSummarySheet and only fake the HTTP boundary
 * (`globalThis.fetch`), so the real fetchSuperfish client, URLs, JSON bodies, abort signals and
 * DOM rendering are exercised. Fixtures are synthetic; no real model or host is called.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createElement, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CompanionMessage, CompanionPendingProposal } from "../src/domain/companion.ts";
import type { HomeSnapshot } from "../src/domain/home.ts";
import { FeedbackLayer } from "../src/client/components/Feedback.tsx";
import { Home } from "../src/client/companion/Home.tsx";
import { ThreadSummarySheet } from "../src/client/companion/ThreadSummarySheet.tsx";
import {
  THREAD_SUMMARY_EMPTY_TEXT,
  THREAD_SUMMARY_MODEL_NOTICE,
  threadSummaryErrorMessage,
  threadSummaryStaleReasonText,
  type ThreadSummaryRefreshResultDto,
  type ThreadSummarySnapshotDto,
  type ThreadSummaryViewDto,
} from "../src/client/companion/thread-summary-client.ts";

const THREAD_ID = "ct_fixture_tides";
const SUMMARY_PATH = "/superfish/api/companion/thread-summary";
const REFRESH_PATH = "/superfish/api/companion/thread-summary/refresh";
const CANDIDATES_PATH = "/superfish/api/companion/thread-summary/candidates";
const META = { ts: "2026-12-21T00:00:02.000Z", durationMs: 1 } as const;
const LIMITS = { textMaxChars: 4000, maxSourceMessages: 200, historyDefaultLimit: 10, historyMaxLimit: 20 } as const;

interface FakeResult {
  readonly status: number;
  readonly body: unknown;
}
interface CapturedRequest {
  readonly url: string;
  readonly method: string;
  readonly body: unknown;
  readonly headers: Readonly<Record<string, string>>;
  readonly signal: AbortSignal | null | undefined;
}
type SummaryHandler = (req: CapturedRequest, query: URLSearchParams) => FakeResult | Promise<FakeResult>;
type RefreshHandler = (req: CapturedRequest, body: Record<string, unknown>) => FakeResult | Promise<FakeResult>;

function envelope(data: unknown): unknown {
  return { ok: true, data, error: null, meta: META };
}
function errorEnvelope(code: string, message: string): unknown {
  return { ok: false, data: null, error: { code, message }, meta: META };
}
function okReply(data: unknown): FakeResult {
  return { status: 200, body: envelope(data) };
}
function failReply(status: number, code: string, message = "raw-provider-error-secret"): FakeResult {
  return { status, body: errorEnvelope(code, message) };
}

const env = {
  calls: [] as CapturedRequest[],
  home: (() => homeSnapshot()) as () => HomeSnapshot,
  messages: (() => MESSAGES) as (query: URLSearchParams) => CompanionMessage[] | Promise<CompanionMessage[]>,
  summary: ((_req, query) => okReply(emptySnapshot(query.get("threadId") ?? THREAD_ID))) as SummaryHandler,
  refresh: (() => failReply(500, "UNEXPECTED_REFRESH")) as RefreshHandler,
  candidates: (() => okReply({ threadId: THREAD_ID, pendingCount: 0, items: [] })) as SummaryHandler,
};

const MESSAGES: CompanionMessage[] = [
  { id: "cm_fixture_1", threadId: THREAD_ID, role: "user", createdAt: "2026-12-21T07:59:00.000Z", text: "潮汐航标在哪里？" },
  { id: "cm_fixture_2", threadId: THREAD_ID, role: "assistant", createdAt: "2026-12-21T08:00:00.000Z", text: "东岸的潮汐航标。", model: "test/one" },
];

const PENDING: CompanionPendingProposal = {
  messageId: "cm_fixture_proposal", threadId: THREAD_ID, threadTitle: "潮汐观测计划", kind: "memory",
  text: "潮汐航标在海岸东侧。", createdAt: "2026-12-21T08:00:00.000Z",
};

function homeSnapshot(pendingProposals: CompanionPendingProposal[] = []): HomeSnapshot {
  return {
    profile: {
      id: "sf_fixture_owner", createdAt: "2026-12-20T00:00:00.000Z", modelRef: "test/one", quiet: false, allowContext: true,
    },
    defaultRef: "test/one", hasRuntime: true, quietMode: false,
    recent: [{ id: THREAD_ID, title: "潮汐观测计划", createdAt: "2026-12-21T07:00:00.000Z", updatedAt: "2026-12-21T08:00:00.000Z" }],
    upcoming: [], due: [], pendingProposals, projects: [], ready: null,
  };
}

function makeSummary(overrides: Partial<ThreadSummaryViewDto> = {}): ThreadSummaryViewDto {
  return {
    id: "cts_fixture_v1", threadId: THREAD_ID, version: 1, coveredStartSeq: 1, coveredEndSeq: 4,
    sourceMessageIds: ["cm_fixture_1", "cm_fixture_2"], text: "潮汐观测摘要：先确认潮位，再安排航标巡检。",
    status: "active", generationKind: "trusted_model_summary", modelRunId: null,
    createdAt: "2026-12-21T09:00:00.000Z", activatedAt: "2026-12-21T09:00:00.000Z", retiredAt: null, staleReason: null,
    ...overrides,
  };
}

function makeSnapshot(overrides: Partial<Omit<ThreadSummarySnapshotDto, "active" | "current">> & {
  readonly active?: ThreadSummaryViewDto | null;
  readonly current?: ThreadSummaryViewDto | null;
} = {}): ThreadSummarySnapshotDto {
  const active = overrides.active ?? null;
  const current = overrides.current !== undefined ? overrides.current : active;
  return {
    threadId: THREAD_ID, active, staleReason: null, current,
    history: { items: [], limit: 10, offset: 0, hasMore: false }, limits: LIMITS,
    ...overrides,
  };
}

function emptySnapshot(threadId = THREAD_ID): ThreadSummarySnapshotDto {
  return { ...makeSnapshot(), threadId };
}

function activeSnapshot(summary: ThreadSummaryViewDto, history?: ThreadSummarySnapshotDto["history"]): ThreadSummarySnapshotDto {
  return makeSnapshot({
    active: summary, current: summary,
    history: history ?? { items: [summary], limit: 10, offset: 0, hasMore: false },
  });
}

function installFetch(): void {
  env.calls = [];
  env.home = () => homeSnapshot();
  env.messages = () => MESSAGES;
  env.summary = (_req, query) => okReply(emptySnapshot(query.get("threadId") ?? THREAD_ID));
  env.refresh = () => failReply(500, "UNEXPECTED_REFRESH");
  env.candidates = () => okReply({ threadId: THREAD_ID, pendingCount: 0, items: [] });
  const fake = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    let parsedBody: unknown;
    if (typeof init?.body === "string" && init.body.length > 0) {
      try { parsedBody = JSON.parse(init.body); } catch { parsedBody = init.body; }
    }
    const record: CapturedRequest = {
      url, method, body: parsedBody,
      headers: init?.headers ? { ...(init.headers as Record<string, string>) } : {},
      signal: init?.signal,
    };
    env.calls.push(record);
    const parsed = new URL(url, "http://127.0.0.1");
    let result: FakeResult;
    if (parsed.pathname === "/superfish/api/companion") {
      result = okReply(await env.home());
    } else if (parsed.pathname === "/superfish/api/companion/messages") {
      result = okReply(await env.messages(parsed.searchParams));
    } else if (parsed.pathname === SUMMARY_PATH && method === "GET") {
      result = await env.summary(record, parsed.searchParams);
    } else if (parsed.pathname === REFRESH_PATH && method === "POST") {
      result = await env.refresh(record, (parsedBody as Record<string, unknown> | undefined) ?? {});
    } else if (parsed.pathname === CANDIDATES_PATH && method === "GET") {
      result = await env.candidates(record, parsed.searchParams);
    } else {
      result = failReply(404, "TEST_UNHANDLED", "unexpected fetch " + url);
    }
    const text = typeof result.body === "string" ? result.body : JSON.stringify(result.body);
    return { ok: result.status >= 200 && result.status < 300, status: result.status, text: async () => text } as unknown as Response;
  });
  vi.stubGlobal("fetch", fake);
}

function pathOf(url: string): string {
  return new URL(url, "http://127.0.0.1").pathname;
}
function summaryGets(): CapturedRequest[] {
  return env.calls.filter((call) => call.method === "GET" && pathOf(call.url) === SUMMARY_PATH);
}
function refreshPosts(): CapturedRequest[] {
  return env.calls.filter((call) => call.method === "POST" && pathOf(call.url) === REFRESH_PATH);
}

function renderHome(initial?: HomeSnapshot) {
  if (initial) env.home = () => initial;
  return render(createElement(FeedbackLayer, null, createElement(Home, {
    active: true, quick: false, onClose: () => {}, onTheme: () => {}, onNavigate: () => {}, onSource: () => {},
  })));
}
function renderSheet(threadId = THREAD_ID, onClose: () => void = () => {}) {
  return render(createElement(ThreadSummarySheet, { threadId, onClose }));
}

async function openThreadFromHome(): Promise<void> {
  const recent = await screen.findByRole("button", { name: /潮汐观测计划/ });
  fireEvent.click(recent);
  await screen.findByRole("log", { name: "与 SuperFish 的对话" });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

beforeEach(() => {
  installFetch();
  window.requestAnimationFrame = ((cb: FrameRequestCallback) => { cb(0); return 1; }) as typeof window.requestAnimationFrame;
  delete (window as unknown as Record<string, unknown>).__pwned;
  delete (window as unknown as Record<string, unknown>).__pwned2;
  delete (window as unknown as Record<string, unknown>).__pwned3;
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("Home integration — 对话摘要 entry", () => {
  it("H1: 未打开对话时不显示对话摘要入口，也不请求摘要接口", async () => {
    renderHome();
    await screen.findByText("最近对话");
    expect(screen.queryByRole("button", { name: "对话摘要" })).toBeNull();
    expect(summaryGets()).toHaveLength(0);
    expect(refreshPosts()).toHaveLength(0);
  });

  it("H2: 打开线程后显示入口；点击只 GET 一次摘要，不发 POST，关闭重开重新 GET", async () => {
    renderHome();
    await openThreadFromHome();
    const entry = await screen.findByRole("button", { name: "对话摘要" });
    expect(summaryGets()).toHaveLength(0); // merely opening a thread never reads/generates a summary
    fireEvent.click(entry);
    const dialog = await screen.findByRole("dialog", { name: "对话摘要" });
    await within(dialog).findByText(THREAD_SUMMARY_EMPTY_TEXT);
    expect(summaryGets()).toHaveLength(1);
    const req = summaryGets()[0]!;
    expect(req.method).toBe("GET");
    expect(req.url).toBe(`${SUMMARY_PATH}?threadId=${THREAD_ID}&limit=10`);
    expect(req.body).toBeUndefined();
    expect(req.headers.authorization).toBeUndefined();
    expect(req.signal?.aborted).toBe(false);
    expect(refreshPosts()).toHaveLength(0);
    expect(within(dialog).getByText(THREAD_SUMMARY_MODEL_NOTICE)).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "生成摘要" })).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: /强制重建|重新生成/ })).toBeNull();

    fireEvent.click(within(dialog).getByRole("button", { name: /关闭/ }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "对话摘要" })).toBeNull());
    expect(refreshPosts()).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "对话摘要" }));
    await screen.findByRole("dialog", { name: "对话摘要" });
    await waitFor(() => expect(summaryGets()).toHaveLength(2));
    expect(refreshPosts()).toHaveLength(0);
  });

  it("H3: 工具组保持原有按钮顺序，对话摘要仅在开线程后追加；Home inbox 回归不受影响", async () => {
    renderHome(homeSnapshot([PENDING]));
    const inbox = await screen.findByRole("region", { name: /待你确认的记忆建议/ });
    expect(within(inbox).getByText(PENDING.text)).toBeTruthy();
    const homeTools = screen.getByRole("button", { name: "历史对话" }).parentElement as HTMLElement;
    expect(within(homeTools).getAllByRole("button").map((b) => b.textContent?.trim()))
      .toEqual(["历史对话", "记录", "主页对话设置", "她的自我", "核心记忆", "工具能力", "审计账本"]);
    expect(screen.getByRole("button", { name: "核心记忆" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "她的自我" })).toBeTruthy();
    expect(within(homeTools).queryByRole("button", { name: "对话摘要" })).toBeNull();

    await openThreadFromHome();
    const entry = await screen.findByRole("button", { name: "对话摘要" });
    const threadTools = entry.parentElement as HTMLElement;
    expect(within(threadTools).getAllByRole("button").map((b) => b.textContent?.trim()))
      .toEqual(["历史对话", "记录", "主页对话设置", "她的自我", "核心记忆", "工具能力", "审计账本", "对话摘要"]);
    expect(screen.queryByRole("region", { name: /待你确认的记忆建议/ })).toBeNull();
  });

  it("H4: 开始新对话后对话摘要入口消失", async () => {
    renderHome();
    await openThreadFromHome();
    await screen.findByRole("button", { name: "对话摘要" });
    fireEvent.click(screen.getByRole("button", { name: "新对话" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "对话摘要" })).toBeNull());
    expect(screen.queryByRole("dialog", { name: "对话摘要" })).toBeNull();
    expect(summaryGets()).toHaveLength(0);
  });
});

describe("ThreadSummarySheet — read-only states", () => {
  it("C1: 空态显示固定文案、生成入口与模型调用告知；打开不触发 POST", async () => {
    renderSheet();
    await screen.findByText(THREAD_SUMMARY_EMPTY_TEXT);
    expect(screen.getByRole("button", { name: "生成摘要" })).toBeTruthy();
    expect(screen.getByText(THREAD_SUMMARY_MODEL_NOTICE)).toBeTruthy();
    expect(screen.getByText("不会自动生成")).toBeTruthy();
    expect(screen.getByText("仅主人可见")).toBeTruthy();
    expect(screen.getByRole("dialog", { name: "对话摘要" })).toBeTruthy();
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(screen.queryByRole("heading", { name: /当前生效的摘要/ })).toBeNull();
    expect(summaryGets()).toHaveLength(1);
    expect(summaryGets()[0]!.url).toBe(`${SUMMARY_PATH}?threadId=${THREAD_ID}&limit=10`);
    expect(refreshPosts()).toHaveLength(0);
  });

  it("C2: 有效 active 展示全文（可滚动 pre-wrap 上限 4000）、版本、覆盖 seq、生成时间；历史只读不重复当前版", async () => {
    const longText = "第一段：潮汐观测。\n" + "甲".repeat(3980) + "\nEND";
    const v1 = makeSummary({ id: "cts_fixture_v1", version: 1, status: "retired", retiredAt: "2026-12-21T09:30:00.000Z", text: "更早的版本一摘要。", coveredStartSeq: 1, coveredEndSeq: 2 });
    const v2 = makeSummary({ id: "cts_fixture_v2", version: 2, text: longText, coveredStartSeq: 5, coveredEndSeq: 12, createdAt: "2026-12-21T10:15:00.000Z", activatedAt: "2026-12-21T10:15:00.000Z" });
    env.summary = () => okReply(makeSnapshot({ active: v2, current: v2, history: { items: [v2, v1], limit: 10, offset: 0, hasMore: false } }));
    renderSheet();
    await screen.findByRole("heading", { name: /当前生效的摘要/ });
    const dialog = screen.getByRole("dialog", { name: "对话摘要" });
    const textEl = dialog.querySelector(".sf-ts-text");
    expect(textEl).not.toBeNull();
    expect(textEl!.textContent).toBe(longText);
    expect(textEl!.textContent!.length).toBeLessThanOrEqual(4000);
    expect(screen.getByText("版本 v2")).toBeTruthy();
    expect(screen.getByText("覆盖 seq 5–12")).toBeTruthy();
    expect(dialog.querySelector(`time[datetime="${v2.createdAt}"]`)).not.toBeNull();
    expect(screen.getByText("生效中")).toBeTruthy();
    expect(screen.getByRole("button", { name: "更新摘要" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "生成摘要" })).toBeNull();
    // The active version is shown once; older history is present as a collapsed read-only entry.
    expect(Array.from(dialog.querySelectorAll(".sf-ts-text")).filter((el) => el.textContent === longText)).toHaveLength(1);
    expect(screen.getByText("历史版本（只读）")).toBeTruthy();
    expect(screen.getByText("更早的版本一摘要。")).toBeTruthy();
    const historyDetails = dialog.querySelector(".sf-ts-details") as HTMLDetailsElement | null;
    expect(historyDetails).not.toBeNull();
    expect(historyDetails!.open).toBe(false);
    expect(refreshPosts()).toHaveLength(0);
  });

  it("C3: 历史分页「加载更早版本」带 offset 请求并追加旧版本", async () => {
    const v3 = makeSummary({ id: "cts_fixture_v3", version: 3, text: "第三版摘要正文", coveredStartSeq: 9, coveredEndSeq: 12 });
    const v2 = makeSummary({ id: "cts_fixture_v2", version: 2, status: "retired", retiredAt: "2026-12-21T10:00:00.000Z", text: "第二版摘要正文", coveredStartSeq: 5, coveredEndSeq: 8 });
    const v1 = makeSummary({ id: "cts_fixture_v1", version: 1, status: "retired", retiredAt: "2026-12-21T09:00:00.000Z", text: "第一版摘要正文", coveredStartSeq: 1, coveredEndSeq: 4 });
    env.summary = (_req, query) => {
      const offset = query.get("offset");
      if (offset === "2") {
        return okReply(makeSnapshot({ active: v3, current: v3, history: { items: [v1], limit: 10, offset: 2, hasMore: false } }));
      }
      return okReply(makeSnapshot({ active: v3, current: v3, history: { items: [v3, v2], limit: 10, offset: 0, hasMore: true } }));
    };
    renderSheet();
    await screen.findByText("第三版摘要正文");
    expect(screen.getByText("第二版摘要正文")).toBeTruthy();
    expect(screen.queryByText("第一版摘要正文")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "加载更早版本" }));
    await screen.findByText("第一版摘要正文");
    expect(summaryGets()).toHaveLength(2);
    const pageQuery = new URL(summaryGets()[1]!.url, "http://127.0.0.1").searchParams;
    expect(pageQuery.get("threadId")).toBe(THREAD_ID);
    expect(pageQuery.get("limit")).toBe("10");
    expect(pageQuery.get("offset")).toBe("2");
    expect(screen.getByText("第二版摘要正文")).toBeTruthy();
    expect(screen.getAllByText("第三版摘要正文")).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "加载更早版本" })).toBeNull();
    expect(refreshPosts()).toHaveLength(0);
  });

  it("C4: active 为空且 staleReason=thread_advanced 时提示原因，并展示 history 最近的过期版本（可折叠只读）", async () => {
    const staleV1 = makeSummary({ id: "cts_fixture_stale", version: 1, status: "stale", staleReason: "thread_advanced", text: "旧的过期摘要正文", coveredStartSeq: 1, coveredEndSeq: 4 });
    env.summary = () => okReply(makeSnapshot({
      active: null, staleReason: "thread_advanced", current: staleV1,
      history: { items: [staleV1], limit: 10, offset: 0, hasMore: false },
    }));
    renderSheet();
    await screen.findByText(/对话有新消息，旧摘要暂不参与下一轮回答/);
    const dialog = screen.getByRole("dialog", { name: "对话摘要" });
    expect(dialog.textContent).not.toContain("thread_advanced");
    expect(screen.queryByRole("heading", { name: /当前生效的摘要/ })).toBeNull();
    expect(screen.queryByText(THREAD_SUMMARY_EMPTY_TEXT)).toBeNull();
    expect(screen.getByRole("button", { name: "更新摘要" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "生成摘要" })).toBeNull();
    const old = dialog.querySelector("details.sf-ts-old") as HTMLDetailsElement | null;
    expect(old).not.toBeNull();
    expect(old!.open).toBe(false);
    expect(old!.querySelector("summary")!.textContent).toContain("查看旧摘要（只读）");
    expect(old!.textContent).toContain("版本 v1");
    expect(old!.textContent).toContain("旧的过期摘要正文");
    expect(screen.getAllByText("旧的过期摘要正文")).toHaveLength(1);
    expect((screen.getByRole("button", { name: "更新摘要" }) as HTMLButtonElement).disabled).toBe(false);
    expect(refreshPosts()).toHaveLength(0);
  });

  it("C5: 其余 staleReason 映射为固定友好说明，不回显原始 token", () => {
    expect(threadSummaryStaleReasonText("thread_advanced")).toBe("对话有新消息，旧摘要暂不参与下一轮回答。");
    expect(threadSummaryStaleReasonText("thread_missing")).toContain("原对话已不存在");
    expect(threadSummaryStaleReasonText("empty_thread")).toContain("对话当前没有消息");
    expect(threadSummaryStaleReasonText("source_missing")).toContain("来源消息已缺失");
    expect(threadSummaryStaleReasonText("range_mismatch")).toContain("消息范围已变化");
    expect(threadSummaryStaleReasonText("corrupt")).toContain("未能通过校验");
    expect(threadSummaryStaleReasonText("some_unknown_token")).not.toContain("some_unknown_token");
    expect(threadSummaryStaleReasonText(null)).toBe("");
  });
});

describe("ThreadSummarySheet — GET failures", () => {
  it("C6: GET 失败显示固定安全错误并可重试，不自动重试、不泄原始错误", async () => {
    let attempts = 0;
    env.summary = () => {
      attempts += 1;
      if (attempts === 1) return failReply(502, "HTTP_502", '<img src=x onerror="window.__pwned=1"> raw-upstream-secret sk-live-123');
      return okReply(activeSnapshot(makeSummary({ text: "重试后读到的摘要" })));
    };
    renderSheet();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("暂时无法完成摘要请求，请稍后重试。");
    expect(alert.textContent).not.toContain("raw-upstream-secret");
    expect(alert.textContent).not.toContain("sk-live-123");
    expect(alert.querySelector("img")).toBeNull();
    expect((window as unknown as Record<string, unknown>).__pwned).toBeUndefined();
    expect(summaryGets()).toHaveLength(1);
    expect(refreshPosts()).toHaveLength(0);
    expect(screen.queryByRole("button", { name: /生成摘要|更新摘要/ })).toBeNull();
    const retry = within(alert).getByRole("button", { name: "重试" });
    fireEvent.click(retry);
    await screen.findByText("重试后读到的摘要");
    expect(summaryGets()).toHaveLength(2);
    expect(refreshPosts()).toHaveLength(0);
  });

  it("C7: GET 403 提示仅限主人，不提供生成入口", async () => {
    env.summary = () => failReply(403, "OWNER_REQUIRED", "该接口仅限宿主所有者（owner）访问与操作");
    renderSheet();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("仅限主人查看和更新对话摘要。");
    expect(within(alert).getByRole("button", { name: "重试" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /生成摘要|更新摘要/ })).toBeNull();
    expect(summaryGets()).toHaveLength(1);
    expect(refreshPosts()).toHaveLength(0);
  });

  it("C8: GET 404 区分对话不存在与功能未启用", async () => {
    env.summary = () => failReply(404, "SUMMARY_THREAD_NOT_FOUND", "对话不存在，无法生成摘要。");
    renderSheet();
    expect((await screen.findByRole("alert")).textContent).toContain("对话不存在，无法生成摘要。");
    expect(refreshPosts()).toHaveLength(0);
    cleanup();

    installFetch();
    env.summary = () => failReply(404, "COMPANION_THREAD_SUMMARY_DISABLED", "对话摘要功能未启用。");
    renderSheet();
    expect((await screen.findByRole("alert")).textContent).toContain("对话摘要功能未启用。");
    expect(refreshPosts()).toHaveLength(0);
  });
});

describe("ThreadSummarySheet — explicit manual generation only", () => {
  it("C9: 点击生成只 POST 一次 {threadId,force:false}，成功后更新视图并给 notice，无强制重建按钮", async () => {
    const v1 = makeSummary({ id: "cts_fixture_v1", version: 1, text: "首次生成的摘要正文", coveredStartSeq: 1, coveredEndSeq: 2 });
    let summaryReads = 0;
    env.summary = () => {
      summaryReads += 1;
      return okReply(summaryReads === 1 ? emptySnapshot() : activeSnapshot(v1));
    };
    env.refresh = () => okReply({ summary: { ...v1, ownerId: "sf_internal_owner_must_not_render" }, generated: true } satisfies ThreadSummaryRefreshResultDto & { ownerId: string });
    renderSheet();
    await screen.findByText(THREAD_SUMMARY_EMPTY_TEXT);
    const dialog = screen.getByRole("dialog", { name: "对话摘要" });
    expect(within(dialog).queryByRole("button", { name: /强制重建|重新生成/ })).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "生成摘要" }));

    await screen.findByText("首次生成的摘要正文");
    await screen.findByText("已生成新的对话摘要（版本 v1）。");
    expect(refreshPosts()).toHaveLength(1);
    const post = refreshPosts()[0]!;
    expect(post.url).toBe(REFRESH_PATH);
    expect(post.method).toBe("POST");
    expect(post.body).toEqual({ threadId: THREAD_ID, force: false });
    expect(JSON.stringify(post.body)).toBe('{"threadId":"ct_fixture_tides","force":false}');
    expect(String(post.headers["content-type"] ?? "")).toContain("application/json");
    expect(summaryGets()).toHaveLength(2); // initial read + authoritative reload after the POST
    expect(dialog.textContent).not.toContain("sf_internal_owner_must_not_render");
    expect(screen.getByRole("button", { name: "更新摘要" })).toBeTruthy();
    expect(dialog.querySelector("time")?.getAttribute("datetime")).toBe(v1.createdAt);
    expect(within(dialog).queryByRole("button", { name: /强制重建|重新生成/ })).toBeNull();
  });

  it("C10: 生成期间显示「正在生成…」并禁用重复点击；只发一次 POST", async () => {
    const v1 = makeSummary({ text: "异步生成的摘要正文" });
    const pending = deferred<FakeResult>();
    let summaryReads = 0;
    env.summary = () => {
      summaryReads += 1;
      return okReply(summaryReads === 1 ? emptySnapshot() : activeSnapshot(v1));
    };
    env.refresh = () => pending.promise;
    renderSheet();
    await screen.findByText(THREAD_SUMMARY_EMPTY_TEXT);
    fireEvent.click(screen.getByRole("button", { name: "生成摘要" }));
    const busyButton = screen.getByRole("button", { name: "正在生成…" }) as HTMLButtonElement;
    expect(busyButton.disabled).toBe(true);
    expect(busyButton.getAttribute("aria-busy")).toBe("true");
    expect(screen.getByTestId("thread-summary-panel").getAttribute("aria-busy")).toBe("true");
    fireEvent.click(busyButton);
    fireEvent.click(screen.getByRole("button", { name: "正在生成…" }));
    expect(refreshPosts()).toHaveLength(1);

    await act(async () => {
      pending.resolve(okReply({ summary: v1, generated: true } satisfies ThreadSummaryRefreshResultDto));
    });
    await screen.findByText("异步生成的摘要正文");
    await screen.findByText("已生成新的对话摘要（版本 v1）。");
    const settled = screen.getByRole("button", { name: "更新摘要" }) as HTMLButtonElement;
    expect(settled.disabled).toBe(false);
    expect(refreshPosts()).toHaveLength(1);
    expect(summaryGets()).toHaveLength(2);
  });

  it("C11: 后端判定已是最新时给出 no-op notice 且不声称生成新版本", async () => {
    const v2 = makeSummary({ id: "cts_fixture_v2", version: 2, text: "当前已经最新的摘要" });
    const snap = activeSnapshot(v2);
    env.summary = () => okReply(snap);
    env.refresh = () => okReply({ summary: v2, generated: false, reason: "up_to_date" } satisfies ThreadSummaryRefreshResultDto);
    renderSheet();
    await screen.findByText("当前已经最新的摘要");
    fireEvent.click(screen.getByRole("button", { name: "更新摘要" }));
    await screen.findByText("当前摘要已是最新，无需重新生成。");
    expect(screen.queryByText(/已生成新的对话摘要/)).toBeNull();
    expect(screen.getByText("当前已经最新的摘要")).toBeTruthy();
    expect(refreshPosts()).toHaveLength(1);
    expect(refreshPosts()[0]!.body).toEqual({ threadId: THREAD_ID, force: false });
    expect(summaryGets()).toHaveLength(2);
  });

  it("C12: POST 502 失败保留旧摘要与历史，显示安全错误；按钮恢复可重试，重试成功后更新", async () => {
    const v1 = makeSummary({ id: "cts_fixture_v1", version: 1, status: "retired", retiredAt: "2026-12-21T09:30:00.000Z", text: "更早的历史版本 v1" });
    const v2 = makeSummary({ id: "cts_fixture_v2", version: 2, text: "当前仍有效的摘要 v2", coveredStartSeq: 5, coveredEndSeq: 8 });
    const v3 = makeSummary({ id: "cts_fixture_v3", version: 3, text: "重试后生成的新摘要 v3", coveredStartSeq: 5, coveredEndSeq: 12 });
    let attempts = 0;
    env.summary = () => okReply(attempts === 0
      ? makeSnapshot({ active: v2, current: v2, history: { items: [v2, v1], limit: 10, offset: 0, hasMore: false } })
      : makeSnapshot({ active: v3, current: v3, history: { items: [v3, v2, v1], limit: 10, offset: 0, hasMore: false } }));
    env.refresh = () => {
      attempts += 1;
      if (attempts === 1) return failReply(502, "SUMMARY_GENERATION_FAILED", '<img src=x onerror="window.__pwned=1"> raw-exception-secret');
      return okReply({ summary: v3, generated: true } satisfies ThreadSummaryRefreshResultDto);
    };
    renderSheet();
    await screen.findByText("当前仍有效的摘要 v2");
    fireEvent.click(screen.getByRole("button", { name: "更新摘要" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("摘要生成失败，未写入新版本。");
    expect(alert.textContent).not.toContain("raw-exception-secret");
    expect(alert.querySelector("img")).toBeNull();
    expect((window as unknown as Record<string, unknown>).__pwned).toBeUndefined();
    expect(screen.getByText("当前仍有效的摘要 v2")).toBeTruthy();
    expect(screen.getByText("更早的历史版本 v1")).toBeTruthy();
    expect(screen.queryByText(/已生成新的对话摘要|当前摘要已是最新/)).toBeNull();
    expect(refreshPosts()).toHaveLength(1);
    expect(summaryGets()).toHaveLength(1); // failed POST must not reload/overwrite the view
    const retry = screen.getByRole("button", { name: "更新摘要" }) as HTMLButtonElement;
    expect(retry.disabled).toBe(false);

    fireEvent.click(retry);
    await screen.findByText("重试后生成的新摘要 v3");
    await screen.findByText("已生成新的对话摘要（版本 v3）。");
    expect(refreshPosts()).toHaveLength(2);
    expect(summaryGets()).toHaveLength(2);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getAllByText("当前仍有效的摘要 v2")).toHaveLength(1);
    expect(screen.getAllByText("更早的历史版本 v1")).toHaveLength(1);
  });

  it("C13: POST 409（过期摘要来源不完整）保留旧摘要与 stale 提示，显示固定安全错误且可重试", async () => {
    const staleV1 = makeSummary({ id: "cts_fixture_stale", version: 1, status: "stale", staleReason: "thread_advanced", text: "旧的过期摘要正文" });
    const staleSnap = makeSnapshot({
      active: null, staleReason: "thread_advanced", current: staleV1,
      history: { items: [staleV1], limit: 10, offset: 0, hasMore: false },
    });
    env.summary = () => okReply(staleSnap);
    env.refresh = () => failReply(409, "SUMMARY_SOURCE_INCOMPLETE", '<script>window.__pwned=1</script> provider stack trace');
    renderSheet();
    await screen.findByText(/对话有新消息，旧摘要暂不参与下一轮回答/);
    fireEvent.click(screen.getByRole("button", { name: "更新摘要" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("上一版摘要的来源消息不完整，已停止生成。");
    expect(alert.textContent).not.toContain("provider stack trace");
    expect(alert.querySelector("script")).toBeNull();
    expect((window as unknown as Record<string, unknown>).__pwned).toBeUndefined();
    expect(screen.getByText("旧的过期摘要正文")).toBeTruthy();
    expect(screen.getByText(/对话有新消息，旧摘要暂不参与下一轮回答/)).toBeTruthy();
    expect(screen.queryByText(/已生成新的对话摘要|当前摘要已是最新/)).toBeNull();
    expect((screen.getByRole("button", { name: "更新摘要" }) as HTMLButtonElement).disabled).toBe(false);
    expect(refreshPosts()).toHaveLength(1);
    expect(summaryGets()).toHaveLength(1);
  });

  it("C14: 错误码映射为固定安全文案（400/409/502/503/403/404 及未知码）", () => {
    expect(threadSummaryErrorMessage("SUMMARY_INVALID")).toBe("摘要请求无效。");
    expect(threadSummaryErrorMessage("HTTP_400")).toContain("摘要请求无效");
    expect(threadSummaryErrorMessage("SUMMARY_EMPTY_THREAD")).toBe("空对话不能生成摘要。");
    expect(threadSummaryErrorMessage("SUMMARY_SOURCE_INCOMPLETE")).toBe("上一版摘要的来源消息不完整，已停止生成。");
    expect(threadSummaryErrorMessage("SUMMARY_GENERATION_FAILED")).toBe("摘要生成失败，未写入新版本。");
    expect(threadSummaryErrorMessage("SUMMARY_MODEL_UNAVAILABLE")).toBe("当前没有可用的对话模型，未生成摘要。");
    expect(threadSummaryErrorMessage("OWNER_REQUIRED")).toBe("仅限主人查看和更新对话摘要。");
    expect(threadSummaryErrorMessage("HTTP_403")).toBe("仅限主人查看和更新对话摘要。");
    expect(threadSummaryErrorMessage("SUMMARY_THREAD_NOT_FOUND")).toBe("对话不存在，无法生成摘要。");
    expect(threadSummaryErrorMessage("HTTP_404")).toBe("对话不存在或已被移除。");
    expect(threadSummaryErrorMessage("COMPANION_THREAD_SUMMARY_DISABLED")).toBe("对话摘要功能未启用。");
    expect(threadSummaryErrorMessage("SUMMARY_STORAGE_FAILED")).toBe("摘要读取或保存失败，未写入新版本。");
    for (const code of ["HTTP_502", "HTTP_503", "TIMEOUT"]) expect(threadSummaryErrorMessage(code)).toContain("稍后重试");
    const unknown = threadSummaryErrorMessage("provider-secret-token-xyz");
    expect(unknown).not.toContain("provider-secret-token-xyz");
    expect(unknown.length).toBeGreaterThan(0);
  });
});

describe("ThreadSummarySheet — cancellation, safety and polling", () => {
  it("C15: 切换 threadId 时中止旧 GET 并清空状态，迟到的旧响应不会串到新线程", async () => {
    const pendingA = deferred<FakeResult>();
    const aSummary = makeSummary({ id: "cts_fixture_a", threadId: "ct_thread_a", text: "A 对话的摘要" });
    const bSummary = makeSummary({ id: "cts_fixture_b", threadId: "ct_thread_b", text: "B 对话的摘要" });
    env.summary = (_req, query) => {
      const id = query.get("threadId");
      if (id === "ct_thread_a") return pendingA.promise;
      if (id === "ct_thread_b") return okReply(activeSnapshot(bSummary));
      return failReply(404, "SUMMARY_THREAD_NOT_FOUND");
    };
    const view = renderSheet("ct_thread_a");
    await waitFor(() => expect(summaryGets()).toHaveLength(1));
    expect(screen.getByText("正在读取对话摘要…")).toBeTruthy();
    const requestA = summaryGets()[0]!;
    expect(requestA.url).toContain("threadId=ct_thread_a");

    view.rerender(createElement(ThreadSummarySheet, { threadId: "ct_thread_b", onClose: () => {} }));
    await screen.findByText("B 对话的摘要");
    expect(requestA.signal?.aborted).toBe(true);
    await waitFor(() => expect(summaryGets()).toHaveLength(2));
    expect(summaryGets()[1]!.url).toContain("threadId=ct_thread_b");
    expect(screen.queryByText("A 对话的摘要")).toBeNull();

    await act(async () => {
      pendingA.resolve(okReply(activeSnapshot(aSummary)));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.queryByText("A 对话的摘要")).toBeNull();
    expect(screen.getByText("B 对话的摘要")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(summaryGets()).toHaveLength(2);
    expect(refreshPosts()).toHaveLength(0);
  });

  it("C16: 生成期间关闭弹层会中止请求；迟到成功响应不会再刷新/写入，重开是全新状态", async () => {
    function SheetHost() {
      const [open, setOpen] = useState(true);
      return createElement("div", null,
        open ? createElement(ThreadSummarySheet, { threadId: THREAD_ID, onClose: () => setOpen(false) }) : null,
        createElement("button", { type: "button", onClick: () => setOpen(true) }, "再次打开摘要"));
    }
    const pending = deferred<FakeResult>();
    const late = makeSummary({ text: "迟到的生成摘要不应出现" });
    env.summary = () => okReply(emptySnapshot());
    render(createElement(SheetHost));
    await screen.findByText(THREAD_SUMMARY_EMPTY_TEXT);
    env.refresh = () => pending.promise;
    fireEvent.click(screen.getByRole("button", { name: "生成摘要" }));
    await waitFor(() => expect(refreshPosts()).toHaveLength(1));
    const post = refreshPosts()[0]!;
    expect(screen.getByRole("button", { name: "正在生成…" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /关闭/ }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "对话摘要" })).toBeNull());
    expect(post.signal?.aborted).toBe(true);

    await act(async () => {
      pending.resolve(okReply({ summary: late, generated: true } satisfies ThreadSummaryRefreshResultDto));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(summaryGets()).toHaveLength(1); // no follow-up reload for the closed sheet
    expect(screen.queryByRole("dialog", { name: "对话摘要" })).toBeNull();
    expect(screen.queryByText("迟到的生成摘要不应出现")).toBeNull();
    expect(screen.queryByText(/已生成新的对话摘要/)).toBeNull();
    expect(refreshPosts()).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "再次打开摘要" }));
    await screen.findByRole("dialog", { name: "对话摘要" });
    await screen.findByText(THREAD_SUMMARY_EMPTY_TEXT);
    expect(summaryGets()).toHaveLength(2);
    expect(screen.queryByText("迟到的生成摘要不应出现")).toBeNull();
    expect(refreshPosts()).toHaveLength(1);
  });

  it("C17: 摘要/历史中的 <script>、<img onerror> 等按纯文本显示，不执行也不生成元素", async () => {
    const hostileActive = '<script>window.__pwned=1</script><img src=x onerror="window.__pwned2=1">\n摘要正文 <b>不加粗</b>';
    const hostileOld = '<img src=y onerror="window.__pwned3=1">旧历史 <script>window.__pwned3=1</script>';
    const active = makeSummary({ id: "cts_fixture_hostile", version: 2, text: hostileActive });
    const old = makeSummary({ id: "cts_fixture_old", version: 1, status: "retired", retiredAt: "2026-12-21T09:00:00.000Z", text: hostileOld });
    env.summary = () => okReply(makeSnapshot({ active, current: active, history: { items: [active, old], limit: 10, offset: 0, hasMore: false } }));
    renderSheet();
    await screen.findByRole("heading", { name: /当前生效的摘要/ });
    const dialog = screen.getByRole("dialog", { name: "对话摘要" });
    expect(dialog.textContent).toContain(hostileActive);
    expect(dialog.textContent).toContain(hostileOld);
    expect(dialog.querySelector("script")).toBeNull();
    expect(dialog.querySelector("img")).toBeNull();
    expect(dialog.querySelector("b")).toBeNull();
    expect((window as unknown as Record<string, unknown>).__pwned).toBeUndefined();
    expect((window as unknown as Record<string, unknown>).__pwned2).toBeUndefined();
    expect((window as unknown as Record<string, unknown>).__pwned3).toBeUndefined();
  });

  it("C18: 打开并停留期间不轮询、不自动生成（fake timers 前进 120s 无额外请求）", async () => {
    const active = makeSummary({ text: "不自动轮询的摘要" });
    env.summary = () => okReply(activeSnapshot(active));
    vi.useFakeTimers();
    try {
      renderSheet();
      for (let i = 0; i < 8; i += 1) {
        await act(async () => { await Promise.resolve(); });
      }
      expect(summaryGets()).toHaveLength(1);
      expect(screen.getByText("不自动轮询的摘要")).toBeTruthy();
      const before = env.calls.length;
      await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
      expect(env.calls.length).toBe(before);
      expect(summaryGets()).toHaveLength(1);
      expect(refreshPosts()).toHaveLength(0);
      expect(screen.getByText("不自动轮询的摘要")).toBeTruthy();
      expect(screen.queryByRole("alert")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
