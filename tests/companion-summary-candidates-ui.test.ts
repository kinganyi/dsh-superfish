// @vitest-environment jsdom
/**
 * Phase 2 P2 — ThreadSummarySheet summary-candidate area (T27–T29).
 * Mounts the real component and fakes only the HTTP boundary (global fetch).
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ThreadSummarySheet } from "../src/client/companion/ThreadSummarySheet.tsx";
import type {
  ThreadSummaryCandidateListDto,
  ThreadSummaryCandidateViewDto,
  ThreadSummarySnapshotDto,
  ThreadSummaryViewDto,
} from "../src/client/companion/thread-summary-client.ts";

const THREAD_ID = "ct_candidate_fixture";
const SNAPSHOT = "/superfish/api/companion/thread-summary";
const CANDIDATES = "/superfish/api/companion/thread-summary/candidates";
const EXTRACT = `${CANDIDATES}/extract`;
const REVIEW = `${CANDIDATES}/review`;
const AUTO = `${SNAPSHOT}/auto-policy`;
const REFRESH = `${SNAPSHOT}/refresh`;
const META = { ts: "2026-12-22T00:00:02.000Z", durationMs: 1 } as const;
const LIMITS = { textMaxChars: 4000, maxSourceMessages: 200, historyDefaultLimit: 10, historyMaxLimit: 20 } as const;

type Reply = { status: number; body: unknown };
type Captured = { url: string; path: string; method: string; body: unknown; signal: AbortSignal | null | undefined };

function okReply(data: unknown): Reply { return { status: 200, body: { ok: true, data, error: null, meta: META } }; }
function failReply(status: number, code: string, message = "raw-secret-error"): Reply {
  return { status, body: { ok: false, data: null, error: { code, message }, meta: META } };
}

function view(over: Partial<ThreadSummaryViewDto> = {}): ThreadSummaryViewDto {
  return {
    id: "cts_fixture_v1", threadId: THREAD_ID, version: 1, coveredStartSeq: 1, coveredEndSeq: 2,
    sourceMessageIds: ["cm_1", "cm_2"], text: "潮汐观测摘要。", status: "active",
    generationKind: "trusted_model_summary", modelRunId: null,
    createdAt: "2026-12-22T09:00:00.000Z", activatedAt: "2026-12-22T09:00:00.000Z",
    retiredAt: null, staleReason: null, ...over,
  };
}

function snapshot(active: ThreadSummaryViewDto | null = null): ThreadSummarySnapshotDto {
  return {
    threadId: THREAD_ID, active, staleReason: null, current: active,
    history: { items: active ? [active] : [], limit: 10, offset: 0, hasMore: false }, limits: LIMITS,
  };
}

function candidate(over: Partial<ThreadSummaryCandidateViewDto> = {}): ThreadSummaryCandidateViewDto {
  return {
    id: "csc_fixture_1", kind: "memory", text: "候选文本 fixture 一",
    proposedAt: "2026-12-22T09:01:00.000Z", sourceSummaryId: "cts_fixture_v1", sourceSummaryVersion: 1,
    sourceCoveredStartSeq: 1, sourceCoveredEndSeq: 2, sourceMessageIds: ["cm_1", "cm_2"], ...over,
  };
}

const env = {
  calls: [] as Captured[],
  snap: (): Reply => okReply(snapshot()),
  candidates: (): Reply => okReply({ threadId: THREAD_ID, pendingCount: 0, items: [] } satisfies ThreadSummaryCandidateListDto),
  extract: (): Reply | Promise<Reply> => okReply({ created: 0, duplicatesSkipped: 0, items: [] }),
  review: (): Reply | Promise<Reply> => failReply(500, "UNEXPECTED_REVIEW"),
  refresh: (): Reply | Promise<Reply> => failReply(500, "UNEXPECTED_REFRESH"),
};

function isPlain(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function installFetch(): void {
  env.calls = [];
  env.snap = () => okReply(snapshot());
  env.candidates = () => okReply({ threadId: THREAD_ID, pendingCount: 0, items: [] });
  env.extract = () => okReply({ created: 0, duplicatesSkipped: 0, items: [] });
  env.review = () => failReply(500, "UNEXPECTED_REVIEW");
  env.refresh = () => failReply(500, "UNEXPECTED_REFRESH");
  const fake = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(url, "http://127.0.0.1");
    let parsedBody: unknown;
    if (typeof init?.body === "string" && init.body.length > 0) {
      try { parsedBody = JSON.parse(init.body); } catch { parsedBody = init.body; }
    }
    const call: Captured = {
      url, path: parsed.pathname, method: (init?.method ?? "GET").toUpperCase(),
      body: parsedBody, signal: init?.signal,
    };
    env.calls.push(call);
    let reply: Reply | Promise<Reply>;
    if (parsed.pathname === SNAPSHOT && call.method === "GET") reply = env.snap();
    else if (parsed.pathname === AUTO && call.method === "GET") reply = okReply({ enabled: false, minNewMessages: 8, cooldownSeconds: 300, version: 0 });
    else if (parsed.pathname === CANDIDATES && call.method === "GET") reply = env.candidates();
    else if (parsed.pathname === EXTRACT && call.method === "POST") reply = env.extract();
    else if (parsed.pathname === REVIEW && call.method === "POST") reply = env.review();
    else if (parsed.pathname === REFRESH && call.method === "POST") reply = env.refresh();
    else reply = failReply(404, "TEST_UNHANDLED", "unexpected fetch " + url);
    const resolved = await reply;
    const text = JSON.stringify(resolved.body);
    return { ok: resolved.status >= 200 && resolved.status < 300, status: resolved.status, text: async () => text } as unknown as Response;
  });
  vi.stubGlobal("fetch", fake);
}

function callsTo(path: string, method?: string): Captured[] {
  return env.calls.filter((c) => c.path === path && (method === undefined || c.method === method));
}

beforeEach(() => {
  installFetch();
  window.requestAnimationFrame = ((cb: FrameRequestCallback) => { cb(0); return 1; }) as typeof window.requestAnimationFrame;
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("ThreadSummarySheet — summary candidate area", () => {
  it("T27: opening sends one extra read-only candidate GET beside snapshot/auto-policy; no model; empty inactive sheet shows no candidate block; active sheet shows the fixed copy", async () => {
    installFetch();
    const first = render(createElement(ThreadSummarySheet, { threadId: THREAD_ID, onClose: () => {} }));
    await screen.findByText("还没有对话摘要。摘要只用于工作上下文，不是事实记录。");
    await waitFor(() => expect(callsTo(CANDIDATES, "GET")).toHaveLength(1));
    expect(screen.queryByTestId("thread-summary-candidates")).toBeNull();
    expect(callsTo(SNAPSHOT, "GET")).toHaveLength(1);
    expect(callsTo(AUTO, "GET")).toHaveLength(1);
    expect(callsTo(EXTRACT, "POST")).toHaveLength(0);
    first.unmount();

    installFetch();
    env.snap = () => okReply(snapshot(view()));
    render(createElement(ThreadSummarySheet, { threadId: THREAD_ID, onClose: () => {} }));
    const block = await screen.findByTestId("thread-summary-candidates");
    await waitFor(() => expect(callsTo(CANDIDATES, "GET")).toHaveLength(1));
    expect(block.textContent).toContain("可能值得记住的候选（0）");
    expect(block.textContent).toContain("不是事实");
    expect(block.textContent).toContain("确认前不会进入回答");
    expect(block.textContent).toContain("从摘要提出的待确认建议");
    expect(callsTo(SNAPSHOT, "GET")).toHaveLength(1);
    expect(callsTo(AUTO, "GET")).toHaveLength(1);
    expect(callsTo(EXTRACT, "POST")).toHaveLength(0);
    expect(callsTo(REVIEW, "POST")).toHaveLength(0);
  });

  it("T28: extract button exists only with an active summary; one click is exactly one POST, busy blocks a second click, and summary refresh never auto-POSTs; success reloads list and count", async () => {
    installFetch();
    env.snap = () => okReply(snapshot());
    const empty = render(createElement(ThreadSummarySheet, { threadId: THREAD_ID, onClose: () => {} }));
    await screen.findByText("还没有对话摘要。摘要只用于工作上下文，不是事实记录。");
    expect(screen.queryByRole("button", { name: "从摘要提取候选" })).toBeNull();
    empty.unmount();

    installFetch();
    env.snap = () => okReply(snapshot(view()));
    let release!: (r: Reply) => void;
    env.extract = () => new Promise<Reply>((resolve) => { release = resolve; });
    render(createElement(ThreadSummarySheet, { threadId: THREAD_ID, onClose: () => {} }));
    const button = await screen.findByRole("button", { name: "从摘要提取候选" });
    expect(screen.getAllByText("将调用当前对话模型 1 次，可能产生费用").length).toBeGreaterThan(0);
    fireEvent.click(button);
    await waitFor(() => expect(callsTo(EXTRACT, "POST")).toHaveLength(1));
    expect(callsTo(EXTRACT, "POST")[0]!.body).toEqual({ threadId: THREAD_ID });
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    expect(callsTo(EXTRACT, "POST")).toHaveLength(1);
    env.candidates = () => okReply({ threadId: THREAD_ID, pendingCount: 1, items: [candidate()] });
    await act(async () => { release(okReply({ created: 1, duplicatesSkipped: 0, items: [candidate()] })); });
    await screen.findByText("候选文本 fixture 一");
    expect(screen.getByTestId("thread-summary-candidates").textContent).toContain("可能值得记住的候选（1）");
    expect(await screen.findByText("已提取 1 条候选，请逐条确认。")).toBeTruthy();
    // summary refresh success must not automatically call the candidate generator again
    env.refresh = () => okReply({ summary: view({ id: "cts_fixture_v2", version: 2, text: "更新后的摘要" }), generated: true });
    env.snap = () => okReply(snapshot(view({ id: "cts_fixture_v2", version: 2, text: "更新后的摘要" })));
    const before = callsTo(EXTRACT, "POST").length;
    fireEvent.click(screen.getByRole("button", { name: "更新摘要" }));
    await waitFor(() => expect(callsTo(REFRESH, "POST")).toHaveLength(1));
    await waitFor(() => expect(callsTo(SNAPSHOT, "GET").length).toBeGreaterThanOrEqual(2));
    expect(callsTo(EXTRACT, "POST")).toHaveLength(before);
  });

  it("T29: review accept/reject posts only candidateId+decision, removes the item and shows notice; failure keeps the item with role=alert; unmount aborts in-flight review", async () => {
    installFetch();
    env.snap = () => okReply(snapshot(view()));
    env.candidates = () => okReply({ threadId: THREAD_ID, pendingCount: 2, items: [candidate(), candidate({ id: "csc_fixture_2", text: "候选文本 fixture 二" })] });
    env.review = () => okReply({ decision: "accepted", candidateId: "csc_fixture_1", record: { id: "cr_1" } });
    const rendered = render(createElement(ThreadSummarySheet, { threadId: THREAD_ID, onClose: () => {} }));
    const block = await screen.findByTestId("thread-summary-candidates");
    await within(block).findByText("候选文本 fixture 一");
    fireEvent.click(within(block).getAllByRole("button", { name: "保存为记录" })[0]!);
    await waitFor(() => expect(callsTo(REVIEW, "POST")).toHaveLength(1));
    expect(callsTo(REVIEW, "POST")[0]!.body).toEqual({ candidateId: "csc_fixture_1", decision: "accept" });
    await waitFor(() => expect(within(block).queryByText("候选文本 fixture 一")).toBeNull());
    expect(await screen.findByText("已保存为普通记录，可在「记录」里查看或修改")).toBeTruthy();
    env.review = () => okReply({ decision: "rejected", candidateId: "csc_fixture_2", reviewedAt: "2026-12-22T09:02:00.000Z" });
    fireEvent.click(within(block).getAllByRole("button", { name: "忽略" })[0]!);
    await waitFor(() => expect(within(block).queryByText("候选文本 fixture 二")).toBeNull());
    expect(await screen.findByText("已忽略，不再提示")).toBeTruthy();
    rendered.unmount();

    installFetch();
    env.snap = () => okReply(snapshot(view()));
    env.candidates = () => okReply({ threadId: THREAD_ID, pendingCount: 1, items: [candidate({ text: "候选文本 fixture 失败" })] });
    env.review = () => failReply(409, "CANDIDATE_CONFLICT", "raw-provider-secret-should-not-show");
    const failed = render(createElement(ThreadSummarySheet, { threadId: THREAD_ID, onClose: () => {} }));
    await screen.findByText("候选文本 fixture 失败");
    fireEvent.click(screen.getByRole("button", { name: "保存为记录" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("候选状态已变化");
    expect(alert.textContent).not.toContain("raw-provider-secret");
    expect(screen.getByText("候选文本 fixture 失败")).toBeTruthy();
    failed.unmount();

    installFetch();
    env.snap = () => okReply(snapshot(view()));
    env.candidates = () => okReply({ threadId: THREAD_ID, pendingCount: 1, items: [candidate({ text: "候选文本 fixture 挂起" })] });
    env.review = () => new Promise<Reply>(() => {});
    const pending = render(createElement(ThreadSummarySheet, { threadId: THREAD_ID, onClose: () => {} }));
    await screen.findByText("候选文本 fixture 挂起");
    fireEvent.click(screen.getByRole("button", { name: "保存为记录" }));
    await waitFor(() => expect(callsTo(REVIEW, "POST")).toHaveLength(1));
    const sig = callsTo(REVIEW, "POST")[0]!.signal;
    pending.unmount();
    expect(sig?.aborted).toBe(true);
  });
});
