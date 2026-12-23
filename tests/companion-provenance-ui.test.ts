// @vitest-environment jsdom
/**
 * P2 owner UI — Journal "来源与影响" provenance panel (jsdom).
 *
 * Mounts the real CompanionProvenancePanel / Journal and stubs only the HTTP boundary
 * (global fetch), so the real fetchSuperfish client, URLs and JSON envelopes are exercised.
 * Fixtures are synthetic metadata only: no record text, no network.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CompanionRecord } from "../src/domain/companion.ts";
import { CompanionProvenancePanel, PROVENANCE_NODE_PAGE } from "../src/client/companion/CompanionProvenancePanel.tsx";
import { Journal } from "../src/client/companion/Journal.tsx";
import {
  PROVENANCE_IMPACT_LABEL,
  pickProvenanceNode,
  provenanceImpactBucket,
  summarizeProvenanceImpact,
} from "../src/client/companion/provenance-summary.ts";
import type {
  CompanionProvenanceCounts,
  CompanionProvenanceNode,
  CompanionProvenanceViewResult,
} from "../src/client/companion/provenance-client.ts";

const PROV_PATH = "/superfish/api/companion/provenance";
const RECORDS_PATH = "/superfish/api/companion/records";
const HISTORY_PATH = "/superfish/api/companion/history";
const MESSAGE_PATH = "/superfish/api/companion/message";
const AT = "2026-12-21T08:00:00.000Z";
const SECRET = "PROVENANCE-TEXT-SECRET-7Q2";

interface CapturedRequest {
  readonly url: string;
  readonly path: string;
  readonly method: string;
  readonly search: URLSearchParams;
}
interface FakeReply { readonly status: number; readonly body: unknown; }

function envelope(data: unknown): unknown {
  return { ok: true, data, error: null, meta: { ts: "2026-12-23T00:00:00.000Z", durationMs: 1 } };
}
function okReply(data: unknown): FakeReply { return { status: 200, body: envelope(data) }; }
function errReply(status: number, code: string, message = "raw-provider-error-secret"): FakeReply {
  return { status, body: { ok: false, data: null, error: { code, message }, meta: { ts: "2026-12-23T00:00:00.000Z", durationMs: 1 } } };
}

const BASE_NODES: readonly CompanionProvenanceNode[] = [
  { kind: "record", id: "cr_ui_1", status: "current", via: "root" },
  { kind: "message", id: "cm_1", status: null, via: "E01" },
  { kind: "message", id: "cm_2", status: null, via: "E01" },
  { kind: "thread_summary", id: "ts_1", status: "active", via: "E04" },
  { kind: "core_memory", id: "core_1", status: "active", via: "E05" },
  { kind: "self_revision", id: "rev_1", status: "active", via: "E06" },
  { kind: "summary_candidate", id: "cand_1", status: "pending", via: "E10" },
  { kind: "self_suggestion", id: "sug_1", status: "pending", via: "E12" },
];

function countsFor(nodes: readonly CompanionProvenanceNode[], edges = 4): CompanionProvenanceCounts {
  const byKind: Record<string, number> = {
    record: 0, message: 0, thread_summary: 0, core_memory: 0, self_revision: 0, summary_candidate: 0, self_suggestion: 0,
  };
  for (const node of nodes) byKind[node.kind] = (byKind[node.kind] ?? 0) + 1;
  return {
    nodes: nodes.length, edges,
    byKind: byKind as CompanionProvenanceCounts["byKind"],
    forgottenMessages: 1, staleSummaries: 1, selfTaints: 1, forgetAudits: 1,
    acceptedCandidateLinks: 0, acceptedSuggestionLinks: 0,
  };
}

function makeView(overrides: Partial<CompanionProvenanceViewResult> = {}): CompanionProvenanceViewResult {
  const nodes = overrides.nodes ?? BASE_NODES;
  return {
    recordId: overrides.recordId ?? "cr_ui_1",
    record: {
      id: "cr_ui_1", kind: "memory", version: 2, messageId: "cm_1",
      createdAt: AT, updatedAt: AT, versionCount: 3,
    },
    forgottenMessages: [{ messageId: "cm_forgot_1", forgottenAt: AT }],
    staleSummaries: [{ summaryId: "ts_stale_1", threadId: "ct_1", version: 1, status: "stale" }],
    selfTaints: [{ revisionId: "rev_taint_1", taintedAt: AT, revisionStatus: "active" }],
    forgetAudits: [{
      seq: 1, auditId: "fa_1", at: AT, recordId: "cr_ui_1", recordKind: "memory", outcome: "partial",
      errorCode: null, stage: null, rolledBack: false, deleted: true, partial: true,
      retiredCoreMemoryIds: ["core_1"], rejectedCoreMemoryProposalIds: [], forgottenMessageIds: ["cm_1"],
      taintedSelfRevisionIds: [], invalidatedThreads: [], invalidatedSummaryCandidateCount: 0,
      invalidatedSelfSuggestionCount: 0, warnings: ["DEPENDENCY_STORE_NOT_CONFIGURED"],
    }],
    acceptedCandidateLinks: [],
    acceptedSuggestionLinks: [],
    nodes,
    edges: [
      { fromKind: "record", fromId: "cr_ui_1", toKind: "message", toId: "cm_1", via: "E01" },
      { fromKind: "message", fromId: "cm_1", toKind: "thread_summary", toId: "ts_1", via: "E04" },
      { fromKind: "record", fromId: "cr_ui_1", toKind: "core_memory", toId: "core_1", via: "E05" },
      { fromKind: "thread_summary", fromId: "ts_1", toKind: "summary_candidate", toId: "cand_1", via: "E10" },
    ],
    counts: countsFor(nodes),
    truncated: false,
    ...overrides,
  };
}

const RECORD: CompanionRecord = {
  id: "cr_ui_1", kind: "memory", text: "海流观测的私密正文", dueAt: null, validUntil: null,
  expired: false, done: false, createdAt: AT, updatedAt: AT, messageId: null, version: 1,
};

const env = {
  calls: [] as CapturedRequest[],
  provenance: ((search: URLSearchParams) => okReply(makeView({ recordId: search.get("recordId") ?? "cr_ui_1" }))) as
    (search: URLSearchParams) => FakeReply | Promise<FakeReply>,
  records: () => okReply([RECORD]) as FakeReply | Promise<FakeReply>,
  history: () => okReply([RECORD]) as FakeReply | Promise<FakeReply>,
  message: () => okReply(null) as FakeReply | Promise<FakeReply>,
};

function installFetch(): void {
  env.calls = [];
  env.provenance = (search) => okReply(makeView({ recordId: search.get("recordId") ?? "cr_ui_1" }));
  env.records = () => okReply([RECORD]);
  env.history = () => okReply([RECORD]);
  env.message = () => okReply(null);
  const fake = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const parsed = new URL(url, "http://127.0.0.1");
    env.calls.push({ url, path: parsed.pathname, method, search: parsed.searchParams });
    let reply: FakeReply;
    if (parsed.pathname === PROV_PATH && method === "GET") reply = await env.provenance(parsed.searchParams);
    else if (parsed.pathname === RECORDS_PATH && method === "GET") reply = await env.records();
    else if (parsed.pathname === HISTORY_PATH && method === "GET") reply = await env.history();
    else if (parsed.pathname === MESSAGE_PATH && method === "GET") reply = await env.message();
    else reply = errReply(404, "TEST_UNHANDLED", "unexpected fetch " + url);
    const text = typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body);
    return { ok: reply.status >= 200 && reply.status < 300, status: reply.status, text: async () => text } as unknown as Response;
  });
  vi.stubGlobal("fetch", fake);
}

function callsTo(method: string, path: string): CapturedRequest[] {
  return env.calls.filter((call) => call.method === method && call.path === path);
}

function renderPanel(recordId = "cr_ui_1") {
  return render(createElement(CompanionProvenancePanel, { recordId }));
}

async function openPanel(): Promise<HTMLElement> {
  fireEvent.click(screen.getByRole("button", { name: "来源与影响" }));
  return await screen.findByTestId("companion-provenance-panel");
}

beforeEach(() => {
  installFetch();
  window.requestAnimationFrame = ((cb: FrameRequestCallback) => { cb(0); return 1; }) as typeof window.requestAnimationFrame;
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("CompanionProvenancePanel — click-only GET and metadata rendering", () => {
  it("P01: 点击前 0 请求；点击「来源与影响」恰好 1 次 GET，URL 带 encodeURIComponent(recordId)", async () => {
    renderPanel("cr_ui:1");
    expect(env.calls).toHaveLength(0);
    expect(screen.getByRole("button", { name: "来源与影响" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "来源与影响" }));
    await screen.findByTestId("companion-provenance-panel");
    const calls = callsTo("GET", PROV_PATH);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.search.get("recordId")).toBe("cr_ui:1");
    expect(calls[0]!.url).toContain("recordId=cr_ui%3A1");
    expect(env.calls.every((call) => call.method === "GET")).toBe(true);
    expect(env.calls.filter((call) => call.method === "POST")).toHaveLength(0);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(callsTo("GET", PROV_PATH)).toHaveLength(1);
  });

  it("P02: 渲染 byKind 中文计数、关系边、记录版本与节点行 status/via", async () => {
    renderPanel();
    await openPanel();
    expect(screen.getByText("来源与影响（只读）")).toBeTruthy();
    expect(screen.getByText(/按记录间的引用关系列出/)).toBeTruthy();
    expect(screen.getByText(/不等于这次回答用过它/)).toBeTruthy();

    const counts = screen.getByRole("list", { name: "来源计数" });
    for (const text of ["消息 2", "摘要 1", "核心记忆 1", "自我修订 1", "摘要候选 1", "自我修订建议 1", "关系边 4", "记录版本 3"]) {
      expect(counts.textContent, text).toContain(text);
    }
    const list = screen.getByRole("list", { name: "来源节点" });
    const coreRow = within(list).getByText("core_1").closest("li") as HTMLElement;
    expect(coreRow.textContent).toContain("核心记忆");
    expect(coreRow.textContent).toContain("active");
    expect(coreRow.textContent).toContain("E05");
    const recordRow = within(list).getByText("cr_ui_1").closest("li") as HTMLElement;
    expect(recordRow.textContent).toContain("记录");
    expect(recordRow.textContent).toContain("current");
  });

  it("P03: 超过 30 个节点只渲染前 30 条并显示「仅示前 30，共 N 条」", async () => {
    const nodes: CompanionProvenanceNode[] = Array.from({ length: 35 }, (_, index) => ({
      kind: "message", id: `cm_page_${index + 1}`, status: "active", via: "E04",
    }));
    env.provenance = () => okReply(makeView({ nodes, counts: countsFor(nodes) }));
    renderPanel();
    await openPanel();
    const list = screen.getByRole("list", { name: "来源节点" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(PROVENANCE_NODE_PAGE);
    expect(screen.getByText("仅示前 30，共 35 条")).toBeTruthy();
    expect(within(list).queryByText("cm_page_31")).toBeNull();
    expect(within(list).getByText("cm_page_30")).toBeTruthy();
  });

  it("P04: truncated:true 明示「线索未取全，仅显示已取到的部分」", async () => {
    env.provenance = () => okReply(makeView({ truncated: true }));
    renderPanel();
    await openPanel();
    expect(screen.getByText("线索未取全，仅显示已取到的部分")).toBeTruthy();
    expect(screen.getByText("线索未取全，推算可能不完整。")).toBeTruthy();
  });

  it("P05: 「如果现在遗忘」只用可能措辞、带推算声明，并展示痕迹与最近审计", async () => {
    env.provenance = () => okReply(makeView({ nodes: [
      { kind: "core_memory", id: "core_a", status: "active", via: "E05" },
      { kind: "core_memory", id: "core_p", status: "proposed", via: "E05" },
      { kind: "thread_summary", id: "ts_a", status: "active", via: "E04" },
      { kind: "self_revision", id: "rev_a", status: "active", via: "E06" },
      { kind: "summary_candidate", id: "cand_a", status: "pending", via: "E10" },
      { kind: "self_suggestion", id: "sug_a", status: "pending", via: "E12" },
    ] }));
    const { container } = renderPanel();
    await openPanel();
    const text = container.textContent ?? "";
    for (const bucket of Object.keys(PROVENANCE_IMPACT_LABEL) as Array<keyof typeof PROVENANCE_IMPACT_LABEL>) {
      expect(text).toContain(PROVENANCE_IMPACT_LABEL[bucket]);
    }
    expect(text).toContain("按现有来源关系推算，以实际遗忘结果为准。");
    expect(text).toContain("可能");
    expect(text).not.toMatch(/彻底|全部|一定/);
    expect(text).toContain("已遗忘消息 1 条");
    expect(text).toContain("已失效摘要 1 条");
    expect(text).toContain("自我修订污点 1 条");
    expect(text).toContain("结果 partial");
    expect(text).toContain("已删除：是");
    expect(text).toContain("部分：是");
    expect(text).toContain("警告：DEPENDENCY_STORE_NOT_CONFIGURED");
  });

  it("P06: 404 给中性文案「没有更多来源线索。」，不是错误提醒", async () => {
    env.provenance = () => errReply(404, "PROVENANCE_NOT_FOUND", "未找到该记录的来源信息。");
    renderPanel();
    fireEvent.click(screen.getByRole("button", { name: "来源与影响" }));
    await screen.findByText("没有更多来源线索。");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(document.body.textContent).not.toContain("记录不存在");
    expect(document.body.textContent).not.toContain("未找到该记录的来源信息");
  });

  it("P07: 失败给安全文案并可重试（重试后成功，GET 两次）", async () => {
    let attempt = 0;
    env.provenance = () => {
      attempt += 1;
      return attempt === 1 ? errReply(500, "INTERNAL_ERROR", "raw-provider-error-secret") : okReply(makeView());
    };
    renderPanel();
    fireEvent.click(screen.getByRole("button", { name: "来源与影响" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("来源线索暂时无法读取，请稍后重试。");
    expect(alert.textContent).not.toContain("raw-provider-error-secret");
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await screen.findByTestId("companion-provenance-panel");
    expect(callsTo("GET", PROV_PATH)).toHaveLength(2);
    expect(env.calls.every((call) => call.method === "GET")).toBe(true);
  });

  it("P08: 切换记录（key 改变）会清掉旧结果，重新点击才为新记录发 GET", async () => {
    const first = makeView({ recordId: "cr_ui_1", nodes: [{ kind: "message", id: "old_node", status: null, via: "E01" }] });
    const second = makeView({ recordId: "cr_ui_2", nodes: [{ kind: "message", id: "new_node", status: null, via: "E01" }] });
    env.provenance = (search) => okReply(search.get("recordId") === "cr_ui_2" ? second : first);
    const view = render(createElement(CompanionProvenancePanel, { key: "a", recordId: "cr_ui_1" }));
    await openPanel();
    expect(screen.getByText("old_node")).toBeTruthy();
    view.rerender(createElement(CompanionProvenancePanel, { key: "b", recordId: "cr_ui_2" }));
    expect(screen.queryByText("old_node")).toBeNull();
    expect(screen.queryByTestId("companion-provenance-panel")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "来源与影响" }));
    await screen.findByText("new_node");
    expect(callsTo("GET", PROV_PATH)).toHaveLength(2);
    expect(callsTo("GET", PROV_PATH)[1]!.search.get("recordId")).toBe("cr_ui_2");
  });

  it("P09: 全程只 GET，无 POST/PUT/DELETE；响应里多带的 text 等未知字段不显示", async () => {
    const tainted = JSON.parse(JSON.stringify(makeView())) as Record<string, unknown>;
    (tainted as { nodes: unknown[] }).nodes[0] = { ...(tainted as { nodes: object[] }).nodes[0], text: SECRET, prose: SECRET };
    (tainted as { counts: Record<string, unknown> }).counts.extraSecret = SECRET;
    env.provenance = () => okReply(tainted);
    const { container } = renderPanel();
    await openPanel();
    expect(container.textContent).not.toContain(SECRET);
    expect(env.calls.some((call) => ["POST", "PUT", "DELETE", "PATCH"].includes(call.method))).toBe(false);
    expect(env.calls.every((call) => call.method === "GET")).toBe(true);
  });
});

describe("provenance-summary — pure inference helpers", () => {
  it("P10: summarizeProvenanceImpact 的 status→桶映射与未知字段剔除", () => {
    const summary = summarizeProvenanceImpact([
      { kind: "core_memory", id: "cm_a", status: "active", via: "E05", text: SECRET },
      { kind: "core_memory", id: "cm_p", status: "proposed", via: "E05" },
      { kind: "thread_summary", id: "ts_a", status: "active", via: "E04" },
      { kind: "self_revision", id: "rev_a", status: "active", via: "E06" },
      { kind: "summary_candidate", id: "cand_a", status: "pending", via: "E10" },
      { kind: "self_suggestion", id: "sug_a", status: "pending", via: "E12" },
      { kind: "message", id: "msg_a", status: "active", via: "E01" },
      { kind: "unknown", id: "x_a", status: "active", via: "E99" },
    ]);
    expect(summary.groups.map((g) => g.bucket)).toEqual([
      "core_memory_active", "core_memory_proposed", "thread_summary_active",
      "self_revision_active", "summary_candidate_pending", "self_suggestion_pending",
    ]);
    expect(summary.total).toBe(6);
    expect(summary.unmapped).toBe(2);
    expect(JSON.stringify(summary)).not.toContain(SECRET);
    expect(summary.groups[0]).toEqual({
      bucket: "core_memory_active", label: "生效中的核心记忆可能退出回答", count: 1, ids: ["cm_a"],
    });
    expect(provenanceImpactBucket("core_memory", "retired")).toBeNull();
    expect(provenanceImpactBucket("thread_summary", "stale")).toBeNull();
    const picked = pickProvenanceNode({ kind: "core_memory", id: "cm_a", status: "active", via: "E05", text: SECRET, extra: 1 });
    expect(Object.keys(picked ?? {}).sort()).toEqual(["id", "kind", "status", "via"]);
    expect(JSON.stringify(picked)).not.toContain(SECRET);
  });
});

describe("Journal detail integration", () => {
  it("P11: 记录详情出现「来源与影响」按钮，点击前 0 次 provenance GET，点击后恰好 1 次", async () => {
    render(createElement(Journal, {
      shelf: "memory", onClose: () => {}, onChange: () => {}, onOpen: () => {}, onAttach: () => {},
    }));
    const item = await screen.findByRole("button", { name: /海流观测的私密正文/ });
    fireEvent.click(item);
    await screen.findByRole("button", { name: "删除" });
    expect(screen.getByRole("button", { name: "来源与影响" })).toBeTruthy();
    expect(callsTo("GET", PROV_PATH)).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "来源与影响" }));
    await screen.findByTestId("companion-provenance-panel");
    expect(callsTo("GET", PROV_PATH)).toHaveLength(1);
    expect(callsTo("GET", PROV_PATH)[0]!.search.get("recordId")).toBe("cr_ui_1");
    await waitFor(() => expect(callsTo("GET", PROV_PATH)[0]!.method).toBe("GET"));
  });
});
