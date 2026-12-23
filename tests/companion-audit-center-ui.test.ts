// @vitest-environment jsdom
/**
 * P2 owner UI — 「审计账本」 center (jsdom): Home entry, lazy read-only GETs, filters and
 * fail-soft states. Stubs only the HTTP boundary (global fetch); fixtures are synthetic
 * metadata, never prompt/reply text.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HomeSnapshot } from "../src/domain/home.ts";
import { FeedbackLayer } from "../src/client/components/Feedback.tsx";
import { Home } from "../src/client/companion/Home.tsx";
import {
  CompanionAuditCenter,
  FORGET_AUDIT_OUTCOME_LABEL,
  MODEL_CALL_OUTCOME_LABEL,
  MODEL_CALL_SOURCE_LABEL,
} from "../src/client/companion/CompanionAuditCenter.tsx";
import type {
  CompanionForgetAuditRecord,
  CompanionModelCallAuditItem,
} from "../src/client/companion/provenance-client.ts";

const HOME_PATH = "/superfish/api/companion";
const ALERTS_PATH = "/superfish/api/companion/session-alerts";
const CHANGES_PATH = "/superfish/api/companion/changes";
const FORGET_AUDIT_PATH = "/superfish/api/companion/forget/audit";
const MODEL_AUDIT_PATH = "/superfish/api/companion/model-call-audit";
const PROV_PATH = "/superfish/api/companion/provenance";
const SECRET = "AUDIT-PROMPT-SECRET-9W3";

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

function homeSnapshot(): HomeSnapshot {
  return {
    profile: { id: "sf_fixture_owner", createdAt: "2026-12-20T00:00:00.000Z", modelRef: "test/one", quiet: false, allowContext: true },
    defaultRef: "test/one", hasRuntime: true, quietMode: false,
    recent: [{ id: "ct_fixture_tides", title: "潮汐观测计划", createdAt: "2026-12-21T07:00:00.000Z", updatedAt: "2026-12-21T08:00:00.000Z" }],
    upcoming: [], due: [], pendingProposals: [], projects: [], ready: null,
  };
}

const FORGET_PARTIAL: CompanionForgetAuditRecord = {
  seq: 7, auditId: "fa_07", at: "2026-12-22T03:04:05.000Z", recordId: "cr_ui_forget", recordKind: "memory",
  outcome: "partial", errorCode: "FORGET_CORE_MEMORY_FAILED", stage: "core_memory",
  rolledBack: false, deleted: true, partial: true,
  retiredCoreMemoryIds: ["cm_a", "cm_b"], rejectedCoreMemoryProposalIds: ["cmp_a"],
  forgottenMessageIds: ["cm_1"], taintedSelfRevisionIds: ["rev_1"],
  invalidatedThreads: [{ threadId: "ct_1", summaryId: "ts_1", version: 1 }, { threadId: "ct_2" }],
  invalidatedSummaryCandidateCount: 2, invalidatedSelfSuggestionCount: 1,
  warnings: ["DEPENDENCY_STORE_NOT_CONFIGURED"],
};

const MODEL_OK: CompanionModelCallAuditItem = {
  callId: "mca_001", sourceKind: "summary_manual", sourceId: "sum_1", threadId: "ct_1",
  provider: "test-provider", model: "test/model", startedAt: "2026-12-22T03:04:05.000Z",
  finishedAt: "2026-12-22T03:04:06.000Z", durationMs: 123, outcome: "ok", finishKind: "stop",
  errorCode: null, inputTokens: 10, outputTokens: 20, cacheReadTokens: 0,
  cacheWriteTokens: null, reasoningTokens: null,
};

const MODEL_NULLS: CompanionModelCallAuditItem = {
  ...MODEL_OK, callId: "mca_002", sourceKind: "summary_auto", outcome: "timeout",
  inputTokens: null, outputTokens: 0, cacheReadTokens: null, cacheWriteTokens: 0, reasoningTokens: null,
};

function provenanceView(recordId: string) {
  const zero = { record: 0, message: 0, thread_summary: 0, core_memory: 0, self_revision: 0, summary_candidate: 0, self_suggestion: 0 };
  return {
    recordId, record: null, forgottenMessages: [], staleSummaries: [], selfTaints: [], forgetAudits: [],
    acceptedCandidateLinks: [], acceptedSuggestionLinks: [], nodes: [], edges: [],
    counts: { nodes: 0, edges: 0, byKind: zero, forgottenMessages: 0, staleSummaries: 0, selfTaints: 0, forgetAudits: 0, acceptedCandidateLinks: 0, acceptedSuggestionLinks: 0 },
    truncated: false,
  };
}

const env = {
  calls: [] as CapturedRequest[],
  home: () => okReply(homeSnapshot()) as FakeReply | Promise<FakeReply>,
  alerts: () => okReply([]) as FakeReply | Promise<FakeReply>,
  forgetAudit: (() => okReply({ items: [], count: 0 })) as (search: URLSearchParams) => FakeReply | Promise<FakeReply>,
  modelAudit: (() => okReply({ items: [], count: 0 })) as (search: URLSearchParams) => FakeReply | Promise<FakeReply>,
  provenance: (() => okReply(null)) as (search: URLSearchParams) => FakeReply | Promise<FakeReply>,
};

function installFetch(): void {
  env.calls = [];
  env.home = () => okReply(homeSnapshot());
  env.alerts = () => okReply([]);
  env.forgetAudit = () => okReply({ items: [], count: 0 });
  env.modelAudit = () => okReply({ items: [], count: 0 });
  env.provenance = () => okReply(null);
  const fake = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const parsed = new URL(url, "http://127.0.0.1");
    env.calls.push({ url, path: parsed.pathname, method, search: parsed.searchParams });
    let reply: FakeReply;
    if (parsed.pathname === HOME_PATH && method === "GET") reply = await env.home();
    else if (parsed.pathname === ALERTS_PATH && method === "GET") reply = await env.alerts();
    else if (parsed.pathname === CHANGES_PATH && method === "GET") reply = errReply(404, "CHANGES_UNAVAILABLE");
    else if (parsed.pathname === FORGET_AUDIT_PATH && method === "GET") reply = await env.forgetAudit(parsed.searchParams);
    else if (parsed.pathname === MODEL_AUDIT_PATH && method === "GET") reply = await env.modelAudit(parsed.searchParams);
    else if (parsed.pathname === PROV_PATH && method === "GET") reply = await env.provenance(parsed.searchParams);
    else reply = errReply(404, "TEST_UNHANDLED", "unexpected fetch " + url);
    const text = typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body);
    return { ok: reply.status >= 200 && reply.status < 300, status: reply.status, text: async () => text } as unknown as Response;
  });
  vi.stubGlobal("fetch", fake);
}

function callsTo(method: string, path: string): CapturedRequest[] {
  return env.calls.filter((call) => call.method === method && call.path === path);
}

function renderHome() {
  return render(createElement(FeedbackLayer, null, createElement(Home, {
    active: true, quick: false, onClose: () => {}, onTheme: () => {}, onNavigate: () => {}, onSource: () => {},
  })));
}

async function openCenter(): Promise<HTMLElement> {
  renderHome();
  await screen.findByText("最近对话");
  fireEvent.click(screen.getByRole("button", { name: "审计账本" }));
  return await screen.findByRole("dialog", { name: "审计账本" });
}

function renderCenter() {
  return render(createElement(CompanionAuditCenter, { onClose: () => {} }));
}

beforeEach(() => {
  installFetch();
  window.requestAnimationFrame = ((cb: FrameRequestCallback) => { cb(0); return 1; }) as typeof window.requestAnimationFrame;
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Home entry and dialog", () => {
  it("A01: Home 工具条「工具能力」后新增「审计账本」；未打开不请求，打开 dialog 也不自动读", async () => {
    renderHome();
    await screen.findByText("最近对话");
    const tools = screen.getByRole("button", { name: "历史对话" }).parentElement as HTMLElement;
    expect(within(tools).getAllByRole("button").map((b) => b.textContent?.trim()))
      .toEqual(["历史对话", "记录", "主页对话设置", "她的自我", "核心记忆", "工具能力", "审计账本"]);
    expect(callsTo("GET", FORGET_AUDIT_PATH)).toHaveLength(0);
    expect(callsTo("GET", MODEL_AUDIT_PATH)).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "审计账本" }));
    const dialog = await screen.findByRole("dialog", { name: "审计账本" });
    expect(within(dialog).getByText("遗忘审计")).toBeTruthy();
    expect(within(dialog).getByText("模型调用账本")).toBeTruthy();
    expect(within(dialog).getByTestId("companion-audit-center")).toBeTruthy();
    expect(callsTo("GET", FORGET_AUDIT_PATH)).toHaveLength(0);
    expect(callsTo("GET", MODEL_AUDIT_PATH)).toHaveLength(0);

    fireEvent.click(within(dialog).getByRole("button", { name: /关闭/ }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "审计账本" })).toBeNull());
  });
});

describe("遗忘审计", () => {
  it("A02: 点击加载→GET forget/audit?limit=50，显示 count、outcome、partial/warnings 与数组长度", async () => {
    env.forgetAudit = () => okReply({ items: [FORGET_PARTIAL], count: 5 });
    const dialog = await openCenter();
    expect(callsTo("GET", FORGET_AUDIT_PATH)).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole("button", { name: "加载遗忘审计" }));
    await waitFor(() => expect(callsTo("GET", FORGET_AUDIT_PATH)).toHaveLength(1));
    const call = callsTo("GET", FORGET_AUDIT_PATH)[0]!;
    expect([...call.search.keys()].sort()).toEqual(["limit"]);
    expect(call.search.get("limit")).toBe("50");
    await within(dialog).findByText(/仅显示最新 1 条（共 5 条）/);
    expect(within(dialog).getByText("共 5 条", { exact: false })).toBeTruthy();
    const list = within(dialog).getByRole("list", { name: "遗忘审计列表" });
    const row = within(list).getByText("cr_ui_forget").closest("li") as HTMLElement;
    const text = row.textContent ?? "";
    expect(text).toContain("部分完成");
    expect(text).toContain("有警告：DEPENDENCY_STORE_NOT_CONFIGURED");
    expect(text).toContain("partial");
    expect(text).toContain("deleted");
    expect(text).toContain("rolledBack");
    expect(text).toContain("errorCode");
    expect(text).toContain("FORGET_CORE_MEMORY_FAILED");
    expect(row.getAttribute("data-outcome")).toBe("partial");
    expect(row.getAttribute("data-partial")).toBe("true");
    expect(text).toContain("核心记忆退出");
    expect(text).toContain("2");
    expect(text).toContain("自我修订建议作废");
  });

  it("A03: 空态与 404/未启用降级不崩（无 alert）", async () => {
    env.forgetAudit = () => okReply({ items: [], count: 0 });
    const dialog = await openCenter();
    fireEvent.click(within(dialog).getByRole("button", { name: "加载遗忘审计" }));
    await within(dialog).findByText("暂无遗忘审计记录。");
    expect(within(dialog).getByText(/共 0 条/)).toBeTruthy();

    cleanup();
    installFetch();
    env.forgetAudit = () => errReply(404, "HTTP_404", "not found");
    const dialog2 = await openCenter();
    fireEvent.click(within(dialog2).getByRole("button", { name: "加载遗忘审计" }));
    await within(dialog2).findByText("审计账本当前未启用。");
    expect(within(dialog2).queryByRole("alert")).toBeNull();
  });

  it("A04: 每行「查看来源」点击才 GET provenance，recordId 是该行记录", async () => {
    env.forgetAudit = () => okReply({ items: [FORGET_PARTIAL], count: 1 });
    env.provenance = (search) => okReply(provenanceView(search.get("recordId") ?? ""));
    const dialog = await openCenter();
    fireEvent.click(within(dialog).getByRole("button", { name: "加载遗忘审计" }));
    const list = await within(dialog).findByRole("list", { name: "遗忘审计列表" });
    expect(callsTo("GET", PROV_PATH)).toHaveLength(0);
    fireEvent.click(within(list).getByRole("button", { name: "查看来源" }));
    await waitFor(() => expect(callsTo("GET", PROV_PATH)).toHaveLength(1));
    expect(callsTo("GET", PROV_PATH)[0]!.search.get("recordId")).toBe("cr_ui_forget");
    await screen.findByTestId("companion-provenance-panel");
  });
});

describe("模型调用账本", () => {
  it("A05: 点击加载→GET model-call-audit?limit=50（无筛选不带空参数），显示 17 字段与四源四结果标签", async () => {
    const four: CompanionModelCallAuditItem[] = [
      { ...MODEL_OK, callId: "mca_001", sourceKind: "summary_manual", outcome: "ok" },
      { ...MODEL_OK, callId: "mca_002", sourceKind: "summary_auto", outcome: "error" },
      { ...MODEL_OK, callId: "mca_003", sourceKind: "candidate_extract", outcome: "aborted" },
      { ...MODEL_OK, callId: "mca_004", sourceKind: "self_suggest", outcome: "timeout" },
    ];
    env.modelAudit = () => okReply({ items: four, count: 4 });
    const dialog = await openCenter();
    fireEvent.click(within(dialog).getByRole("button", { name: "加载模型调用账本" }));
    await waitFor(() => expect(callsTo("GET", MODEL_AUDIT_PATH)).toHaveLength(1));
    const call = callsTo("GET", MODEL_AUDIT_PATH)[0]!;
    expect([...call.search.keys()].sort()).toEqual(["limit"]);
    expect(call.search.get("limit")).toBe("50");
    const list = await within(dialog).findByRole("list", { name: "模型调用账本列表" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(4);
    for (const label of Object.values(MODEL_CALL_SOURCE_LABEL)) expect(within(list).getByText(label)).toBeTruthy();
    for (const label of Object.values(MODEL_CALL_OUTCOME_LABEL)) expect(within(list).getByText(label)).toBeTruthy();
    const row = dialog.querySelector('[data-call-id="mca_001"]') as HTMLElement;
    expect(row.textContent).toContain("mca_001");
    expect(row.textContent).toContain("test-provider");
    expect(row.textContent).toContain("test/model");
    for (const field of ["callId", "sourceKind", "sourceId", "provider", "model", "startedAt", "finishedAt", "durationMs", "outcome", "finishKind", "errorCode", "inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens"]) {
      expect(row.textContent).toContain(field);
    }
  });

  it("A06: null token 显示「未知」，0 显示 0（不能 ?? 0）", async () => {
    env.modelAudit = () => okReply({ items: [MODEL_NULLS], count: 1 });
    const dialog = await openCenter();
    fireEvent.click(within(dialog).getByRole("button", { name: "加载模型调用账本" }));
    const list = await within(dialog).findByRole("list", { name: "模型调用账本列表" });
    const row = list.querySelector('[data-call-id="mca_002"]') as HTMLElement;
    const valueOf = (field: string): string => {
      const dt = Array.from(row.querySelectorAll("dt")).find((node) => node.textContent === field);
      return dt?.nextElementSibling?.textContent ?? "";
    };
    expect(valueOf("inputTokens")).toBe("未知");
    expect(valueOf("outputTokens")).toBe("0");
    expect(valueOf("cacheReadTokens")).toBe("未知");
    expect(valueOf("cacheWriteTokens")).toBe("0");
    expect(valueOf("reasoningTokens")).toBe("未知");
  });

  it("A07: 筛选 query 对（sourceKind/outcome/threadId）、清筛选后回到只有 limit", async () => {
    env.modelAudit = () => okReply({ items: [], count: 0 });
    const dialog = await openCenter();
    fireEvent.click(within(dialog).getByLabelText("调用来源"));
    fireEvent.click(within(dialog).getByRole("option", { name: "自动摘要" }));
    fireEvent.click(within(dialog).getByLabelText("调用结果"));
    fireEvent.click(within(dialog).getByRole("option", { name: "超时" }));
    fireEvent.change(within(dialog).getByLabelText("会话标识"), { target: { value: "ct_filter_1" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "加载模型调用账本" }));
    await waitFor(() => expect(callsTo("GET", MODEL_AUDIT_PATH)).toHaveLength(1));
    const first = callsTo("GET", MODEL_AUDIT_PATH)[0]!.search;
    expect(first.get("limit")).toBe("50");
    expect(first.get("sourceKind")).toBe("summary_auto");
    expect(first.get("outcome")).toBe("timeout");
    expect(first.get("threadId")).toBe("ct_filter_1");

    fireEvent.click(within(dialog).getByRole("button", { name: "清筛选" }));
    expect(within(dialog).getByLabelText("调用来源").textContent).toContain("不限来源");
    expect(within(dialog).getByLabelText("调用结果").textContent).toContain("不限结果");
    expect((within(dialog).getByLabelText("会话标识") as HTMLInputElement).value).toBe("");
    fireEvent.click(within(dialog).getByRole("button", { name: "加载模型调用账本" }));
    await waitFor(() => expect(callsTo("GET", MODEL_AUDIT_PATH)).toHaveLength(2));
    const second = callsTo("GET", MODEL_AUDIT_PATH)[1]!.search;
    expect([...second.keys()].sort()).toEqual(["limit"]);
  });

  it("A08: count>items 写「仅显示最新 N 条（共 count 条）」；空态有文案", async () => {
    env.modelAudit = () => okReply({ items: [MODEL_OK], count: 8 });
    const dialog = await openCenter();
    fireEvent.click(within(dialog).getByRole("button", { name: "加载模型调用账本" }));
    await within(dialog).findByText(/仅显示最新 1 条（共 8 条）/);
    cleanup();
    installFetch();
    env.modelAudit = () => okReply({ items: [], count: 0 });
    const dialog2 = await openCenter();
    fireEvent.click(within(dialog2).getByRole("button", { name: "加载模型调用账本" }));
    await within(dialog2).findByText("暂无模型调用账本记录。");
  });

  it("A09: 400 → 安全文案，不泄露服务原文；404 → 未启用降级不崩", async () => {
    env.modelAudit = () => errReply(400, "MODEL_CALL_AUDIT_INVALID", "raw-provider-error-secret");
    const dialog = await openCenter();
    fireEvent.click(within(dialog).getByRole("button", { name: "加载模型调用账本" }));
    const alert = await within(dialog).findByRole("alert");
    expect(alert.textContent).toContain("筛选条件无效，请调整后重试。");
    expect(alert.textContent).not.toContain("raw-provider-error-secret");

    cleanup();
    installFetch();
    env.modelAudit = () => errReply(404, "HTTP_404", "not found");
    const dialog2 = await openCenter();
    fireEvent.click(within(dialog2).getByRole("button", { name: "加载模型调用账本" }));
    await within(dialog2).findByText("审计账本当前未启用。");
    expect(within(dialog2).queryByRole("alert")).toBeNull();
  });

  it("A10: 白名单外字段（prompt/回复/推理文本）不显示，页面无 secret 哨兵", async () => {
    env.modelAudit = () => okReply({
      items: [{ ...MODEL_OK, prompt: SECRET, reply: SECRET, reasoningText: SECRET, text: SECRET }],
      count: 1,
    });
    const dialog = await openCenter();
    fireEvent.click(within(dialog).getByRole("button", { name: "加载模型调用账本" }));
    await within(dialog).findByRole("list", { name: "模型调用账本列表" });
    expect(document.body.textContent).not.toContain(SECRET);
    expect(env.calls.every((call) => call.method === "GET")).toBe(true);
    expect(env.calls.some((call) => ["POST", "PUT", "DELETE", "PATCH"].includes(call.method))).toBe(false);
  });
});
