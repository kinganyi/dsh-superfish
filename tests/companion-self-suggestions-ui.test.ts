// @vitest-environment jsdom
/**
 * Phase II P2 identity self growth — Companion self-revision suggestion UI (T25–T28).
 * Mounts the real Self.tsx and ThreadSummarySheet with only the HTTP boundary faked.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CompanionSelf } from "../src/client/companion/Self.tsx";
import { ThreadSummarySheet } from "../src/client/companion/ThreadSummarySheet.tsx";
import type {
  CompanionSelfSnapshotDto,
  CompanionSelfSuggestionListDto,
  CompanionSelfSuggestionViewDto,
} from "../src/client/companion/self-client.ts";
import type {
  ThreadSummarySnapshotDto,
  ThreadSummaryViewDto,
} from "../src/client/companion/thread-summary-client.ts";
import type { CompanionSelfRevision } from "../src/domain/companion-self.ts";

const SELF = "/superfish/api/companion/self";
const SUGGESTIONS = "/superfish/api/companion/self/suggestions";
const REVIEW = `${SUGGESTIONS}/review`;
const EXTRACT = `${SUGGESTIONS}/extract`;
const ISSUE = `${SELF}/capabilities/issue`;
const ACT = `${SELF}/capabilities/act`;
const THREAD = "ct_self_suggestion_fixture";
const SNAPSHOT = "/superfish/api/companion/thread-summary";
const CANDIDATES = "/superfish/api/companion/thread-summary/candidates";
const AUTO = `${SNAPSHOT}/auto-policy`;
const REFRESH = `${SNAPSHOT}/refresh`;
const META = { ts: "2026-12-22T00:00:02.000Z", durationMs: 1 } as const;

type Reply = { status: number; body: unknown };
type Captured = { path: string; method: string; body: unknown; signal: AbortSignal | null | undefined };

function okReply(data: unknown): Reply { return { status: 200, body: { ok: true, data, error: null, meta: META } }; }
function failReply(status: number, code: string, message = "raw-secret-error"): Reply {
  return { status, body: { ok: false, data: null, error: { code, message }, meta: META } };
}

const CONTENT = { expression: "表达候选", personality: "性格候选", workPrinciples: "原则候选", relationshipBoundaries: "边界候选" };
const BASE_CONTENT = { expression: "表达基线", personality: "性格基线", workPrinciples: "原则基线", relationshipBoundaries: "边界基线" };

function suggestion(over: Partial<CompanionSelfSuggestionViewDto> = {}): CompanionSelfSuggestionViewDto {
  return {
    id: "csu_fixture_1", content: CONTENT, reason: "摘要里她观察到主人希望表达更简洁。",
    proposedAt: "2026-12-22T09:01:00.000Z", sourceThreadId: THREAD, sourceSummaryId: "cts_fixture_2",
    sourceSummaryVersion: 2, sourceCoveredStartSeq: 1, sourceCoveredEndSeq: 4,
    sourceMessageIds: ["cm_1", "cm_2"], ...over,
  };
}

function draftRevision(over: Partial<CompanionSelfRevision> = {}): CompanionSelfRevision {
  return {
    id: "self_9", companionId: "cid_fixture", revision: 2, status: "draft", authorKind: "owner",
    proposedBy: "owner", approvedBy: null, reviewedBy: null, decisionNote: "自我修订候选 csu_fixture_1",
    parentRevisionId: null, rollbackOfRevisionId: null, sourceRefs: [], createdAt: "2026-12-22T09:02:00.000Z",
    updatedAt: "2026-12-22T09:02:00.000Z", activatedAt: null, retiredAt: null, reviewedAt: null, version: 1,
    ...CONTENT, ...over,
  };
}

function selfSnapshot(over: Partial<CompanionSelfSnapshotDto> = {}): CompanionSelfSnapshotDto {
  const constitution = { version: "companion-constitution-v1", immutable: true, clauses: [] } as const;
  return {
    identity: { id: "cid_fixture", createdAt: "2026-12-01T00:00:00.000Z", ownerId: "owner" },
    constitution,
    activeRevision: null, activeRevisionId: null, activeVersion: null, headRevision: 1,
    effective: {
      source: "safe_fallback", constitutionVersion: "companion-constitution-v1", constitution,
      revision: null, content: BASE_CONTENT, activeRevisionId: null, activeRevision: null, version: null,
    },
    revisions: [], pendingDrafts: [], pendingProposals: [], capabilities: [],
    fieldLimits: { expression: 1000, personality: 1000, workPrinciples: 2000, relationshipBoundaries: 1000 },
    ...over,
  } as CompanionSelfSnapshotDto;
}

function threadView(over: Partial<ThreadSummaryViewDto> = {}): ThreadSummaryViewDto {
  return {
    id: "cts_fixture_v1", threadId: THREAD, version: 1, coveredStartSeq: 1, coveredEndSeq: 2,
    sourceMessageIds: ["cm_1", "cm_2"], text: "潮汐观测摘要。", status: "active",
    generationKind: "trusted_model_summary", modelRunId: null,
    createdAt: "2026-12-22T09:00:00.000Z", activatedAt: "2026-12-22T09:00:00.000Z",
    retiredAt: null, staleReason: null, ...over,
  };
}

function threadSnapshot(active: ThreadSummaryViewDto | null = null): ThreadSummarySnapshotDto {
  return {
    threadId: THREAD, active, staleReason: null, current: active,
    history: { items: active ? [active] : [], limit: 10, offset: 0, hasMore: false },
    limits: { textMaxChars: 4000, maxSourceMessages: 200, historyDefaultLimit: 10, historyMaxLimit: 20 },
  };
}

const env = {
  calls: [] as Captured[],
  self: (): Reply => okReply(selfSnapshot()),
  suggestions: (): Reply => okReply({ pendingCount: 0, items: [] } satisfies CompanionSelfSuggestionListDto),
  review: (): Reply | Promise<Reply> => failReply(500, "UNEXPECTED_REVIEW"),
  issue: (): Reply => failReply(500, "UNEXPECTED_ISSUE"),
  act: (): Reply => failReply(500, "UNEXPECTED_ACT"),
  threadSnapshot: (): Reply => okReply(threadSnapshot(null)),
  candidates: (): Reply => okReply({ threadId: THREAD, pendingCount: 0, items: [] }),
  extract: (): Reply | Promise<Reply> => okReply({ created: 0, duplicatesSkipped: 0, items: [] }),
  refresh: (): Reply => failReply(500, "UNEXPECTED_REFRESH"),
};

function installFetch(): void {
  env.calls = [];
  env.self = () => okReply(selfSnapshot());
  env.suggestions = () => okReply({ pendingCount: 0, items: [] });
  env.review = () => failReply(500, "UNEXPECTED_REVIEW");
  env.issue = () => failReply(500, "UNEXPECTED_ISSUE");
  env.act = () => failReply(500, "UNEXPECTED_ACT");
  env.threadSnapshot = () => okReply(threadSnapshot(null));
  env.candidates = () => okReply({ threadId: THREAD, pendingCount: 0, items: [] });
  env.extract = () => okReply({ created: 0, duplicatesSkipped: 0, items: [] });
  env.refresh = () => failReply(500, "UNEXPECTED_REFRESH");
  const fake = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(url, "http://127.0.0.1");
    let parsedBody: unknown;
    if (typeof init?.body === "string" && init.body.length > 0) {
      try { parsedBody = JSON.parse(init.body); } catch { parsedBody = init.body; }
    }
    const call: Captured = {
      path: parsed.pathname, method: (init?.method ?? "GET").toUpperCase(),
      body: parsedBody, signal: init?.signal,
    };
    env.calls.push(call);
    let reply: Reply | Promise<Reply>;
    if (parsed.pathname === SELF && call.method === "GET") reply = env.self();
    else if (parsed.pathname === SUGGESTIONS && call.method === "GET") reply = env.suggestions();
    else if (parsed.pathname === REVIEW && call.method === "POST") reply = env.review();
    else if (parsed.pathname === ISSUE && call.method === "POST") reply = env.issue();
    else if (parsed.pathname === ACT && call.method === "POST") reply = env.act();
    else if (parsed.pathname === SNAPSHOT && call.method === "GET") reply = env.threadSnapshot();
    else if (parsed.pathname === CANDIDATES && call.method === "GET") reply = env.candidates();
    else if (parsed.pathname === AUTO && call.method === "GET") reply = okReply({ enabled: false, minNewMessages: 8, cooldownSeconds: 300, version: 0 });
    else if (parsed.pathname === EXTRACT && call.method === "POST") reply = env.extract();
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

describe("Self.tsx — 她根据经历提出的自我修订候选", () => {
  it("T25: opening sends one extra read-only suggestions GET; empty state copy; a candidate shows four fields, reason, source line and the not-yet-effective disclaimer; A1 failure only marks the area unavailable", async () => {
    installFetch();
    const first = render(createElement(CompanionSelf, { onClose: () => {} }));
    await screen.findByText(/她根据经历提出的自我修订候选（0）/);
    await waitFor(() => expect(callsTo(SUGGESTIONS, "GET")).toHaveLength(1));
    expect(callsTo(SELF, "GET").length).toBeGreaterThanOrEqual(1);
    expect(callsTo(EXTRACT, "POST")).toHaveLength(0);
    expect(screen.getByText("暂无自我修订候选。打开一条对话的摘要面板，点「就此摘要征求自我修订候选」。")).toBeTruthy();
    first.unmount();

    installFetch();
    env.suggestions = () => okReply({ pendingCount: 1, items: [suggestion()] } satisfies CompanionSelfSuggestionListDto);
    render(createElement(CompanionSelf, { onClose: () => {} }));
    const block = await screen.findByTestId("companion-self-suggestions");
    await within(block).findByText("表达候选");
    expect(block.textContent).toContain("她根据经历提出的自我修订候选（1）");
    expect(block.textContent).toContain("不是生效修订");
    expect(block.textContent).toContain("她的理由 · 模型生成，不是事实");
    expect(block.textContent).toContain("来自摘要 v2 · 覆盖 seq 1–4");
    expect(block.textContent).toContain("性格候选");
    expect(block.textContent).toContain("原则候选");
    expect(block.textContent).toContain("边界候选");
    expect(block.textContent).toContain("摘要里她观察到主人希望表达更简洁。");
    cleanup();

    installFetch();
    env.suggestions = () => failReply(500, "SELF_SUGGESTION_STORAGE_FAILED");
    render(createElement(CompanionSelf, { onClose: () => {} }));
    await screen.findByText("她的自我档案");
    await screen.findByText("自我修订候选暂时不可用。");
    expect(screen.getByText("当前生效")).toBeTruthy();
  });

  it("T26: accept needs the local confirm, posts only suggestionId+decision, shows the draft notice, reloads pendingDrafts, and never calls issue/act", async () => {
    installFetch();
    const draft = draftRevision();
    env.suggestions = () => okReply({ pendingCount: 1, items: [suggestion()] });
    env.review = () => {
      env.self = () => okReply(selfSnapshot({ headRevision: 2, pendingDrafts: [draft] }));
      return okReply({ decision: "accepted", suggestionId: "csu_fixture_1", acceptedRevisionId: "self_9", revision: draft });
    };
    render(createElement(CompanionSelf, { onClose: () => {} }));
    const block = await screen.findByTestId("companion-self-suggestions");
    await within(block).findByText("表达候选");
    fireEvent.click(within(block).getByRole("button", { name: "采纳为草稿…" }));
    expect(within(block).getByText(/确认采纳为第 2 版草稿（不会生效）/)).toBeTruthy();
    expect(callsTo(REVIEW, "POST")).toHaveLength(0);
    fireEvent.click(within(block).getByRole("button", { name: "确认采纳为草稿" }));
    await waitFor(() => expect(callsTo(REVIEW, "POST")).toHaveLength(1));
    expect(callsTo(REVIEW, "POST")[0]!.body).toEqual({ suggestionId: "csu_fixture_1", decision: "accept" });
    expect(Object.keys(callsTo(REVIEW, "POST")[0]!.body as object).sort()).toEqual(["decision", "suggestionId"]);
    await screen.findByText(/已采纳为第 2 版草稿（尚未生效）/);
    await screen.findByText("第 2 版草稿");
    expect(callsTo(ISSUE, "POST")).toHaveLength(0);
    expect(callsTo(ACT, "POST")).toHaveLength(0);
    expect(env.calls.some((c) => c.path.includes("capabilities"))).toBe(false);
  });

  it("T26b: review error keeps the candidate and shows a role=alert safe message; dismiss removes it with the fixed notice", async () => {
    installFetch();
    env.suggestions = () => okReply({ pendingCount: 1, items: [suggestion()] });
    env.review = () => failReply(409, "SELF_SUGGESTION_INVALID", "raw-secret-error");
    render(createElement(CompanionSelf, { onClose: () => {} }));
    const block = await screen.findByTestId("companion-self-suggestions");
    await within(block).findByText("表达候选");
    fireEvent.click(within(block).getByRole("button", { name: "采纳为草稿…" }));
    fireEvent.click(within(block).getByRole("button", { name: "确认采纳为草稿" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("自我修订候选");
    expect(alert.textContent).not.toContain("raw-secret-error");
    expect(within(block).getByText("表达候选")).toBeTruthy();
    cleanup();

    installFetch();
    env.suggestions = () => okReply({ pendingCount: 1, items: [suggestion()] });
    env.review = () => okReply({ decision: "dismissed", suggestionId: "csu_fixture_1", reviewedAt: "2026-12-22T09:03:00.000Z" });
    render(createElement(CompanionSelf, { onClose: () => {} }));
    const block2 = await screen.findByTestId("companion-self-suggestions");
    await within(block2).findByText("表达候选");
    fireEvent.click(within(block2).getByRole("button", { name: "忽略" }));
    await waitFor(() => expect(screen.queryByText("表达候选")).toBeNull());
    expect(await screen.findByText("已忽略，不再提示。")).toBeTruthy();
    expect(callsTo(REVIEW, "POST")[0]!.body).toEqual({ suggestionId: "csu_fixture_1", decision: "dismiss" });
  });

  it("T27: after accept the draft can still be enabled through the existing 启用草稿… capability flow — issue self_revision.activate + act", async () => {
    installFetch();
    const draft = draftRevision();
    env.suggestions = () => okReply({ pendingCount: 1, items: [suggestion()] });
    env.review = () => {
      env.self = () => okReply(selfSnapshot({ headRevision: 2, pendingDrafts: [draft] }));
      return okReply({ decision: "accepted", suggestionId: "csu_fixture_1", acceptedRevisionId: "self_9", revision: draft });
    };
    env.issue = () => okReply({ capabilityId: "cap_1", token: "tok_1", expiresAt: "2026-12-22T09:05:00.000Z", action: "self_revision.activate", target: { kind: "self_revision", id: "self_9", revision: "2" } });
    env.act = () => okReply({ capabilityId: "cap_1", action: "self_revision.activate", revision: draftRevision({ status: "active" }) });
    render(createElement(CompanionSelf, { onClose: () => {} }));
    const block3 = await screen.findByTestId("companion-self-suggestions");
    await within(block3).findByText("表达候选");
    fireEvent.click(within(block3).getByRole("button", { name: "采纳为草稿…" }));
    fireEvent.click(within(block3).getByRole("button", { name: "确认采纳为草稿" }));
    await screen.findByText("第 2 版草稿");
    expect(callsTo(ISSUE, "POST")).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "启用草稿…" }));
    fireEvent.click(screen.getByRole("button", { name: "确认启用" }));
    await waitFor(() => expect(callsTo(ISSUE, "POST")).toHaveLength(1));
    expect(callsTo(ISSUE, "POST")[0]!.body).toMatchObject({ action: "self_revision.activate", targetId: "self_9", targetRevision: 1 });
    await waitFor(() => expect(callsTo(ACT, "POST")).toHaveLength(1));
    expect(callsTo(ACT, "POST")[0]!.body).toMatchObject({ action: "self_revision.activate", targetId: "self_9" });
    expect(await screen.findByText("已启用第 2 版自我修订。")).toBeTruthy();
  });
});

describe("ThreadSummarySheet — 就此摘要征求自我修订候选", () => {
  it("T28: the button exists only with a usable active summary; one click sends exactly one extract POST {threadId}; busy blocks; success shows the fixed notice; summary refresh never auto-POSTs", async () => {
    installFetch();
    const empty = render(createElement(ThreadSummarySheet, { threadId: THREAD, onClose: () => {} }));
    await screen.findByText("还没有对话摘要。摘要只用于工作上下文，不是事实记录。");
    expect(screen.queryByRole("button", { name: "就此摘要征求自我修订候选" })).toBeNull();
    empty.unmount();

    installFetch();
    env.threadSnapshot = () => okReply(threadSnapshot(threadView()));
    let release!: (r: Reply) => void;
    env.extract = () => new Promise<Reply>((resolve) => { release = resolve; });
    render(createElement(ThreadSummarySheet, { threadId: THREAD, onClose: () => {} }));
    const button = await screen.findByRole("button", { name: "就此摘要征求自我修订候选" });
    expect(screen.getAllByText("将调用当前对话模型 1 次，可能产生费用").length).toBeGreaterThan(0);
    fireEvent.click(button);
    await waitFor(() => expect(callsTo(EXTRACT, "POST")).toHaveLength(1));
    expect(callsTo(EXTRACT, "POST")[0]!.body).toEqual({ threadId: THREAD });
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    expect(callsTo(EXTRACT, "POST")).toHaveLength(1);
    await act(async () => { release(okReply({ created: 1, duplicatesSkipped: 0, items: [suggestion()] })); });
    expect(await screen.findByText("已生成 1 条候选，去「她的自我」查看")).toBeTruthy();
    // summary refresh success must not automatically POST the self-suggestion extract
    env.refresh = () => okReply({ summary: threadView({ id: "cts_fixture_v2", version: 2, text: "更新后的摘要" }), generated: true });
    env.threadSnapshot = () => okReply(threadSnapshot(threadView({ id: "cts_fixture_v2", version: 2, text: "更新后的摘要" })));
    const before = callsTo(EXTRACT, "POST").length;
    fireEvent.click(screen.getByRole("button", { name: "更新摘要" }));
    await waitFor(() => expect(callsTo(REFRESH, "POST")).toHaveLength(1));
    await waitFor(() => expect(callsTo(SNAPSHOT, "GET").length).toBeGreaterThanOrEqual(2));
    expect(callsTo(EXTRACT, "POST")).toHaveLength(before);
  });
});
