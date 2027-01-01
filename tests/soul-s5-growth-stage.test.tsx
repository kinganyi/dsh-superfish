// @vitest-environment jsdom
/**
 * S5 · 契约 09「她的成长」成长奇观舞台真数据验收测试。
 *
 * 覆盖：真实 inbox → 新旧对照三栏舞台；候选修订/步骤 diff/记分卡（真实 observed/utility）；
 * 退化警示 + 风险勾选；当场出题考她（无实时试跑接口，只显示真实 cases 与记录，支持
 * POST /functions/:id/cases 存题与 /outcome 登记）；底部三决策真接口（adopt body {}、
 * snooze、reject、preflight）与结果留在原处；高风险审批 decide；空态；四原名子签零删减
 * 与无第二层页签；analysis / proposal 深链不弹回、不自动 POST；+ 新建经验；顶栏暖金 hook。
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createElement, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PENDING_EVOLUTION_POLL_MS,
  SheHomePage,
  usePendingEvolutionSummary,
} from "../src/client/home/index.ts";
import { clearSuperfishCache } from "../src/client/cache.ts";
import { GrowthHome, type GrowthView } from "../src/client/home/growth/GrowthHome.tsx";

// ── fixtures ─────────────────────────────────────────────────────────────────
const METRICS = {
  readyCount: 2,
  brewingCount: 0,
  adoptedTotal: 2,
  editAdoptedTotal: 1,
  rejectedTotal: 1,
  signalsDistilled: 1,
  activeCases: 2,
};

function makeInbox(over: Record<string, unknown> = {}): any {
  return {
    ready: [],
    brewing: [],
    highRiskApprovals: [],
    metrics: { ...METRICS },
    recentSignals: [],
    signalsTotal: 0,
    signalsTotalDistilled: 0,
    analysisOverview: {
      vaultTotalDocs: 12,
      vaultAnalyzedDocs: 8,
      corpusTotalSegments: 90,
      corpusTriagedSegments: 50,
      corpusHighValueSegments: 14,
      corpusJunkSegments: 36,
      analystSessionsExcluded: 0,
      recentBatches: [],
    },
    maxReadyPerScope: 5,
    ...over,
  };
}

function makeProposal(id: string, title: string, over: Record<string, unknown> = {}): any {
  return {
    proposalId: id,
    scopeId: "通用经验",
    kind: "lesson",
    riskTier: "low",
    title,
    body: `${title}的正文`,
    status: "proposed",
    readyState: "ready",
    coldStart: false,
    preflight: {
      passed: true,
      structureOk: true,
      sizeOk: true,
      conflictCount: 0,
      conflictSummary: null,
      replayTotalCases: 1,
      replayPassedCases: 1,
      replayFailedTitles: [],
      coldStart: false,
      blockingReason: null,
    },
    storyCard: {
      headline: title,
      originStory: "来自上一次合作",
      evidenceBasis: "两次对话里的真实记录",
      proposedTitle: title,
      proposedBody: `${title}的正文`,
      impactSummary: `${title}带来的影响`,
      safetyBadge: "低风险",
      coldStartNote: null,
      provenanceKind: "admission",
      provenanceId: id,
    },
    editCount: 0,
    adoptedEditId: null,
    publishedEntryId: null,
    proposedBy: "super-agent-pm",
    proposedAt: "2026-12-30T10:00:00.000Z",
    decidedBy: null,
    decidedAt: null,
    ...over,
  };
}

/** 后端真实形状：记忆准入提案的 scopeId 命中某职能别名 → storyCard.provenanceKind='function'、provenanceId=functionId。 */
function functionProposal(id: string, title: string, over: Record<string, unknown> = {}): any {
  return makeProposal(id, title, {
    storyCard: {
      ...makeProposal(id, title).storyCard,
      provenanceKind: "function",
      provenanceId: "fn-copy",
    },
    ...over,
  });
}

function linkedMemoryProposal(id: string, title: string, over: Record<string, unknown> = {}): any {
  return functionProposal(id, title, over);
}

function makeDetail(options: { candidateSuccess?: number; withCandidate?: boolean } = {}): any {
  const candidateSuccess = options.candidateSuccess ?? 8;
  const live = {
    revisionId: "rev3",
    functionId: "fn-copy",
    revision: 3,
    status: "published",
    body: "线上正文",
    whyChange: "线上版本",
    steps: [
      { stepId: "s-old-1", revisionId: "rev3", ordinal: 1, title: "先看需求", instruction: "读取客户需求", acceptance: "需求清楚", evidenceRequired: false },
      { stepId: "s-old-2", revisionId: "rev3", ordinal: 2, title: "给配色", instruction: "直接报色号", acceptance: "给出一个色号", evidenceRequired: false },
    ],
    observedJson: {
      samples: 10,
      successCount: 6,
      failureCount: 4,
      lastObservedAt: "2026-12-29T10:00:00.000Z",
      lastOutcomes: [{ at: "2026-12-29T10:00:00.000Z", success: false, note: "漏问了用途" }],
    },
    // Backend UtilityScore.score is a 0–1 decimal (successRate × confidence).
    utilityJson: { score: 0.52, successRate: 0.6, samples: 10 },
    gatesJson: {},
    createdAt: "2026-12-20T00:00:00.000Z",
  };
  const candidate = {
    revisionId: "rev4",
    functionId: "fn-copy",
    revision: 4,
    status: "draft",
    body: "候选正文",
    whyChange: "补充用途确认，再给两套配色",
    steps: [
      { stepId: "s-new-1", revisionId: "rev4", ordinal: 1, title: "先看需求", instruction: "读取客户需求与用途", acceptance: "需求清楚", evidenceRequired: false },
      { stepId: "s-new-2", revisionId: "rev4", ordinal: 2, title: "给配色", instruction: "直接报色号", acceptance: "给出一个色号", evidenceRequired: false },
      { stepId: "s-new-3", revisionId: "rev4", ordinal: 3, title: "给两套配色", instruction: "给出两套配色并说明适用场景", acceptance: "两套方案清楚", evidenceRequired: true },
    ],
    observedJson: {
      samples: 10,
      successCount: candidateSuccess,
      failureCount: 10 - candidateSuccess,
      lastObservedAt: "2026-12-30T01:00:00.000Z",
      lastOutcomes: [{ at: "2026-12-30T01:00:00.000Z", success: candidateSuccess >= 6, note: "候选版登记" }],
    },
    utilityJson: { score: candidateSuccess >= 6 ? 0.71 : 0.38, successRate: candidateSuccess / 10, samples: 10 },
    gatesJson: {},
    createdAt: "2026-12-30T00:00:00.000Z",
  };
  return {
    functionId: "fn-copy",
    slug: "copy",
    name: "配色说明",
    summary: "给客户讲清配色的做法",
    level: "L2",
    status: "review",
    revision: 4,
    currentRevisionId: "rev3",
    covers: ["配色"],
    doesNotCover: [],
    skillRef: null,
    originRoleKey: null,
    ownerBotId: null,
    failureStreak: 0,
    blockedReason: null,
    body: "线上正文",
    steps: live.steps,
    cases: [
      {
        caseId: "case-1",
        functionId: "fn-copy",
        kind: "golden",
        sourceKind: "manual",
        title: "客户问配色",
        input: { text: "想要更亮一点的蓝" },
        expectedBehavior: "先确认用途再给两种配色",
        avoidBehavior: "直接报一个色号",
        status: "active",
        createdAt: "2026-12-20T00:00:00.000Z",
      },
      {
        caseId: "case-2",
        functionId: "fn-copy",
        kind: "negative",
        sourceKind: "manual",
        title: "客户临时改交期",
        input: { text: "明天能交吗" },
        expectedBehavior: "先问清影响范围",
        avoidBehavior: "直接答应",
        status: "active",
        createdAt: "2026-12-20T00:00:00.000Z",
      },
    ],
    mountedBots: [],
    revisions: options.withCandidate === false ? [live] : [live, candidate],
    updatedAt: "2026-12-30T00:00:00.000Z",
  };
}

const APPROVAL = {
  approvalId: "apr_high_1",
  subjectKind: "outbound_send",
  subjectId: "out_1",
  headline: "向项目群发送今晚的发布说明",
  requestedBy: "super-agent-pm",
  requestedAt: "2026-12-30T15:10:00.000Z",
  note: "属于外发动作，需要你本人点头",
};

// ── mock server ──────────────────────────────────────────────────────────────
interface Call {
  readonly url: string;
  readonly path: string;
  readonly query: string;
  readonly method: string;
  readonly body: unknown;
}

interface ServerState {
  inbox: any;
  detail?: any;
  details?: Record<string, any>;
  provenance?: any;
  onPost?: (path: string, body: unknown) => Response | undefined;
  getHandlers?: Record<string, () => Response | Promise<Response>>;
}

function envelope(data: unknown, status = 200): Response {
  const payload = { ok: status < 400, data, error: null, meta: { durationMs: 1, ts: "2026-12-30T18:00:00.000Z" } };
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(payload),
    json: async () => payload,
  } as unknown as Response;
}

function failEnvelope(status: number, code: string, message: string): Response {
  const payload = { ok: false, data: null, error: { code, message }, meta: { durationMs: 1, ts: "2026-12-30T18:00:00.000Z" } };
  return {
    ok: false,
    status,
    text: async () => JSON.stringify(payload),
    json: async () => payload,
  } as unknown as Response;
}

function installServer(state: ServerState) {
  const calls: Call[] = [];
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = String(input);
    const rel = raw.replace(/^\/superfish\/api/, "");
    const path = rel.split("?")[0] ?? rel;
    const query = rel.includes("?") ? rel.slice(rel.indexOf("?") + 1) : "";
    const method = (init?.method ?? "GET").toUpperCase();
    let body: unknown = null;
    if (typeof init?.body === "string") {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    calls.push({ url: raw, path, query, method, body });
    if (method !== "GET") {
      const custom = state.onPost?.(path, body);
      if (custom) return custom;
      // Never default an unmocked write to 200 — that would let漏 mock routes pass as success.
      return failEnvelope(404, "UNMOCKED_ROUTE", `unmocked POST ${path}`);
    }
    const handler = state.getHandlers?.[path];
    if (handler) return await handler();
    if (path === "/evolution/inbox") return envelope(state.inbox);
    if (path === "/overview") return envelope({ counts: { pendingDecisions: 0, readyDecisions: 0, memories: 0 } });
    if (path.startsWith("/functions/")) {
      const fnId = decodeURIComponent(path.slice("/functions/".length));
      if (state.details && state.details[fnId]) return envelope(state.details[fnId]);
      if (fnId === "fn-copy" && state.detail) return envelope(state.detail);
      return failEnvelope(404, "FUNCTION_NOT_FOUND", "没有这个职能");
    }
    if (path.startsWith("/provenance/")) return envelope(state.provenance ?? { root: null, hop1: [] });
    if (path === "/analysis/auto-run") return envelope({ runs: [] });
    if (path === "/analysis/overview") return envelope({ recentBatches: [] });
    if (path === "/evolution/tasks") return envelope([]);
    if (path === "/corpus/overview") return envelope({ backfill: { running: false } });
    if (path === "/evolution/signals") return envelope({ items: [], total: 0, limit: 50, offset: 0, hasMore: false });
    return envelope({});
  });
  vi.stubGlobal("fetch", fn);
  return { fn, calls };
}

beforeEach(() => {
  clearSuperfishCache();
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
});

afterEach(() => {
  cleanup();
  clearSuperfishCache();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/**
 * 旧「成长舞台 / 经验分诊 / 后台批次 / 成长记录」四子签页面已不再由 SheHomePage 渲染（产品 IA 合并为
 * 三个一级页签，新验收见 tests/m6x-home.test.tsx）。本文件的舞台/Triage 细粒度回归仍直接挂旧
 * GrowthHome，作为「旧能力真保留」的兼容回归；深链与 SheHomePage 的对接用下方原始用例验证。
 */
function LegacyGrowthHarness(props: { readonly isActive?: boolean }): ReturnType<typeof createElement> {
  const [view, setView] = useState<GrowthView>("stage");
  return createElement(GrowthHome, {
    isActive: props.isActive !== false,
    view,
    onViewChange: setView,
  });
}

function openGrowth(): { view: ReturnType<typeof render> } {
  const view = render(createElement(LegacyGrowthHarness, {}));
  return { view };
}

// ── A. 三栏舞台真实渲染 ──────────────────────────────────────────────────────
describe("成长舞台 · 真实 inbox 与新旧对照", () => {
  it("renders a linked memory proposal with its real body plus the linked function's real test toolkit (cases, evidence records)", async () => {
    const proposal = functionProposal("prop-fn", "把配色说明改得更清楚");
    // 后端真实 DTO 没有目标修订字段；这里的 fixture 只用真实字段（proposal 及其 storyCard 都不带任何 revision 键）。
    expect(Object.keys(proposal).some((key) => /revision/i.test(key))).toBe(false);
    expect(Object.keys(proposal.storyCard).some((key) => /revision/i.test(key))).toBe(false);
    expect(proposal.storyCard.provenanceKind).toBe("function");
    expect(proposal.storyCard.provenanceId).toBe("fn-copy");
    const server = installServer({
      inbox: makeInbox({ ready: [proposal] }),
      detail: makeDetail(),
    });
    const { view } = openGrowth();

    await waitFor(() => {
      expect(within(view.container).getByTestId("sf-growth-title").textContent).toContain("把配色说明改得更清楚");
    });
    // 主对照永远是记忆准入提案（不摆无关草稿修订）：左框现状、右框真要写入记忆库的正文
    const oldFrame = within(view.container).getByTestId("sf-growth-frame-old");
    const newFrame = within(view.container).getByTestId("sf-growth-frame-new");
    expect(oldFrame.textContent).toContain("正在用的做法");
    expect(oldFrame.textContent).toContain("当前尚未收录这条做法");
    expect(newFrame.textContent).toContain("她新练的做法");
    expect(newFrame.textContent).toContain("记忆准入提案 · 工作经验");
    expect(newFrame.textContent).toContain("把配色说明改得更清楚的正文");
    expect(within(view.container).getByTestId("sf-growth-proposal-body").textContent).toBe("把配色说明改得更清楚的正文");
    expect(within(view.container).getByTestId("sf-growth-type-tag").textContent).toBe("记忆准入提案");
    // 关联职能真实测试题工具区（GET /functions/fn-copy 的 cases / revisions）
    const toolkit = await within(view.container).findByTestId("sf-growth-cases", {}, { timeout: 5000 });
    await waitFor(() => {
      expect(toolkit.textContent).toContain("所属职能：配色说明（fn-copy）· 当前线上 v3");
    }, { timeout: 5000 });
    expect(toolkit.textContent).toContain("关联职能的测试题与试用记录");
    expect(toolkit.textContent).toContain("客户问配色");
    fireEvent.click(within(toolkit).getByTestId("sf-growth-case-case-2"));
    const caseDetail = within(toolkit).getByTestId("sf-growth-case-detail");
    expect(caseDetail.textContent).toContain("客户临时改交期");
    expect(caseDetail.textContent).toContain("明天能交吗");
    expect(caseDetail.textContent).toContain("先问清影响范围");
    expect(caseDetail.textContent).toContain("直接答应");
    expect(within(toolkit).getByTestId("sf-growth-case-source").textContent).toBe(
      "来自已保存的测试用例 · 题号 case-2 · 未实时重跑",
    );
    expect(caseDetail.textContent).toContain("未实时重跑");
    expect(caseDetail.textContent).toContain("v3 线上：已登记 10 次（成功 6，失败 4）");
    expect(caseDetail.textContent).toContain("v4 草稿：已登记 10 次（成功 8，失败 2）");
    expect(within(view.container).queryByText(/让她现场试做/)).toBeNull();
    // 测试证据：按真实修订列示登记记录与未通过原因
    const evidence = within(view.container).getByTestId("sf-growth-evidence-card");
    expect(evidence.textContent).toContain("关联职能「配色说明」已保存测试题 2 道（正例 1 · 反例 1）");
    expect(evidence.textContent).toContain("v3 线上：已登记 10 次（成功 6，失败 4）");
    expect(evidence.textContent).toContain("v4 草稿：已登记 10 次（成功 8，失败 2）");
    expect(evidence.textContent).toContain("漏问了用途");
    expect(within(view.container).queryByTestId("sf-growth-degrade-alert")).toBeNull();
    expect(within(view.container).getByTestId("sf-growth-scorecard-card").textContent).toContain("没有职能版本记分卡");
    expect(within(view.container).getByTestId("sf-growth-avatar-smile").getAttribute("data-visible")).toBe("false");
    // 打开页面只发 GET（不产生任何写请求）
    expect(server.calls.filter((call) => call.method !== "GET")).toHaveLength(0);
  });

  it("does not gate a memory proposal's adopt on an unrelated draft's degraded metrics and keeps her serious", async () => {
    installServer({
      inbox: makeInbox({ ready: [functionProposal("prop-fn", "把配色说明改得更清楚")] }),
      detail: makeDetail({ candidateSuccess: 3 }),
    });
    const { view } = openGrowth();
    await waitFor(() => {
      expect(within(view.container).getByTestId("sf-growth-title").textContent).toContain("把配色说明改得更清楚");
    });
    const toolkit = await within(view.container).findByTestId("sf-growth-cases", {}, { timeout: 5000 });
    await waitFor(() => {
      expect(toolkit.textContent).toContain("所属职能：配色说明");
    }, { timeout: 5000 });
    // 关联草稿的真实登记记录照实显示，但绝不亮退化警示带 / 不拦记忆采纳 / 不要求风险勾选
    const evidenceText = within(view.container).getByTestId("sf-growth-evidence-card").textContent ?? "";
    expect(evidenceText).toContain("v3 线上：已登记 10 次（成功 6，失败 4）");
    expect(evidenceText).toContain("v4 草稿：已登记 10 次（成功 3，失败 7）");
    expect(within(view.container).queryByTestId("sf-growth-degrade-alert")).toBeNull();
    expect(within(view.container).queryByTestId("sf-growth-risk-ack")).toBeNull();
    expect(within(view.container).getByTestId("sf-growth-avatar-smile").getAttribute("data-visible")).toBe("false");
    expect(within(view.container).getByTestId("sf-growth-persona").getAttribute("data-smile")).toBe("false");
    const adopt = within(view.container).getByTestId("sf-growth-adopt") as HTMLButtonElement;
    expect(adopt.disabled).toBe(false);
    expect(adopt.textContent).toBe("采纳这条经验");
  });

  it("shows honest empty stage for an empty inbox and links to the batches sub-tab without fake cards", async () => {
    installServer({ inbox: makeInbox() });
    const { view } = openGrowth();
    await waitFor(() => {
      expect(within(view.container).getByTestId("sf-growth-empty").textContent).toContain("现在没有等你拍板的成长提案");
    });
    expect(within(view.container).queryByTestId("sf-growth-compare")).toBeNull();
    expect(within(view.container).queryByTestId("sf-growth-dock")).toBeNull();
    fireEvent.click(within(view.container).getByTestId("sf-growth-empty-batches"));
    expect(within(view.container).getByTestId("sf-growth-tab-batches").getAttribute("aria-selected")).toBe("true");
    expect(within(view.container).getByTestId("sf-growth-panel-batches").hidden).toBe(false);
  });

  it("shows an honest error with retry when inbox fails", async () => {
    let failed = true;
    installServer({
      inbox: makeInbox(),
      getHandlers: {
        "/evolution/inbox": () => (failed ? failEnvelope(500, "INBOX_UNAVAILABLE", "服务暂时不可用") : envelope(makeInbox())),
      },
    });
    const { view } = openGrowth();
    await waitFor(() => {
      expect(within(view.container).getByTestId("sf-growth-error").textContent).toContain("服务暂时不可用");
    });
    failed = false;
    fireEvent.click(within(within(view.container).getByTestId("sf-growth-error")).getByText("重试"));
    await waitFor(() => {
      expect(within(view.container).getByTestId("sf-growth-empty")).toBeTruthy();
    });
  });

  it("renders the experience-proposal comparison without inventing a function candidate", async () => {
    const experience = makeProposal("prop-exp", "先确认交期再排产", { kind: "rule" });
    const server = installServer({ inbox: makeInbox({ ready: [experience] }) });
    const { view } = openGrowth();
    await waitFor(() => {
      expect(within(view.container).getByTestId("sf-growth-title").textContent).toContain("先确认交期再排产");
    });
    const oldFrame = within(view.container).getByTestId("sf-growth-frame-old");
    const newFrame = within(view.container).getByTestId("sf-growth-frame-new");
    expect(oldFrame.textContent).toContain("当前尚未收录这条做法");
    expect(oldFrame.textContent).toContain("现有上下文不会自动应用它；采纳后会写入她的记忆库。");
    expect(newFrame.textContent).toContain("记忆准入提案 · 经验规则");
    expect(newFrame.textContent).toContain("先确认交期再排产");
    expect(newFrame.textContent).toContain("先确认交期再排产的正文");
    expect(within(view.container).getByTestId("sf-growth-type-tag").textContent).toBe("记忆准入提案");
    expect(within(view.container).getByTestId("sf-growth-proposal-type").textContent).toContain("采纳后会写入她的记忆库");
    expect(within(view.container).getByTestId("sf-growth-proposal-body").textContent).toBe("先确认交期再排产的正文");
    expect(within(view.container).getByTestId("sf-growth-scorecard-card").textContent).toContain("没有职能版本记分卡");
    expect(within(view.container).getByTestId("sf-growth-no-cases").textContent).toContain("未关联具体职能，暂无关联测试题与试用记录");
    expect(within(view.container).getByTestId("sf-growth-evidence-card").textContent).toContain("未关联具体职能，暂无关联测试记录");
    expect(within(view.container).queryByTestId("sf-growth-outcome-toggle")).toBeNull();
    expect(server.calls.some((call) => call.path.startsWith("/functions/"))).toBe(false);
  });
});

// ── B. 底部三决策真接口 + 结果留在原处 ─────────────────────────────────────────
describe("成长舞台 · 决策坞真实接口与结果留在原处", () => {
  it("adopt: POST /adopt body {} → stays on the same proposal with result chip; next only on explicit click", async () => {
    const state: ServerState = {
      inbox: makeInbox({
        ready: [functionProposal("prop-fn", "把配色说明改得更清楚"), makeProposal("prop-b", "先确认交期再排产")],
      }),
      detail: makeDetail(),
      onPost: (path) => {
        if (path === "/evolution/proposals/prop-fn/adopt") {
          const adopted = state.inbox.ready[0];
          state.inbox = makeInbox({ ready: [state.inbox.ready[1]] });
          return envelope({
            proposal: { ...adopted, proposalId: "prop-fn", status: "published", readyState: "decided" },
            publishedEntryId: "mem_new_1",
            wasEdited: false,
            signalId: "sig_1",
            distilledCaseId: null,
            redactedCount: 0,
          });
        }
        return undefined;
      },
    };
    const server = installServer(state);
    const { view } = openGrowth();
    await waitFor(() => {
      expect(within(view.container).getByTestId("sf-growth-title").textContent).toContain("把配色说明改得更清楚");
    });
    fireEvent.click(within(view.container).getByTestId("sf-growth-adopt"));
    await waitFor(() => {
      expect(within(view.container).getByTestId("sf-growth-result").textContent).toBe("已采纳写入记忆库");
    });
    const adoptCall = server.calls.find((call) => call.path === "/evolution/proposals/prop-fn/adopt");
    expect(adoptCall?.method).toBe("POST");
    expect(adoptCall?.body).toEqual({});
    // 刷新后 prop-fn 已从 ready 列表消失，但舞台必须仍停在原提案并显示结果
    expect(within(view.container).getByTestId("sf-growth-title").textContent).toContain("把配色说明改得更清楚");
    expect(within(view.container).getByTestId("sf-growth-persona").textContent).toContain("把配色说明改得更清楚");
    expect(within(view.container).queryByTestId("sf-growth-adopt")).toBeNull();
    const nextBtn = within(view.container).getByTestId("sf-growth-next-proposal") as HTMLButtonElement;
    expect(nextBtn.disabled).toBe(false);
    fireEvent.click(nextBtn);
    await waitFor(() => {
      expect(within(view.container).getByTestId("sf-growth-title").textContent).toContain("先确认交期再排产");
    });
    expect(within(view.container).queryByTestId("sf-growth-result")).toBeNull();
  });

  it("adopt failure (400 PROPOSAL_NOT_READY) shows role=alert with backend message, does not fake success, offers preflight", async () => {
    let adoptAttempts = 0;
    const state: ServerState = {
      inbox: makeInbox({ ready: [makeProposal("prop-a", "先确认交期再排产")] }),
      onPost: (path, body) => {
        if (path === "/evolution/proposals/prop-a/adopt") {
          adoptAttempts += 1;
          return failEnvelope(400, "PROPOSAL_NOT_READY", "这条提案还没通过预检");
        }
        if (path === "/evolution/proposals/prop-a/preflight") {
          return envelope({ ...makeProposal("prop-a", "先确认交期再排产"), readyState: "ready" });
        }
        expect(body).toEqual({});
        return undefined;
      },
    };
    const server = installServer(state);
    const { view } = openGrowth();
    await waitFor(() => {
      expect(within(view.container).getByTestId("sf-growth-title").textContent).toContain("先确认交期再排产");
    });
    fireEvent.click(within(view.container).getByTestId("sf-growth-adopt"));
    await waitFor(() => {
      const alert = within(view.container).getByTestId("sf-growth-action-error");
      expect(alert.getAttribute("role")).toBe("alert");
      expect(alert.textContent).toContain("这条提案还没通过预检");
    });
    expect(within(view.container).queryByTestId("sf-growth-result")).toBeNull();
    expect(adoptAttempts).toBe(1);
    expect(within(view.container).getByTestId("sf-growth-adopt")).toBeTruthy();
    const preflight = within(view.container).getByTestId("sf-growth-preflight-retry");
    fireEvent.click(preflight);
    await waitFor(() => {
      expect(server.calls.some((call) => call.path === "/evolution/proposals/prop-a/preflight")).toBe(true);
    });
    const preflightCall = server.calls.find((call) => call.path === "/evolution/proposals/prop-a/preflight");
    expect(preflightCall?.method).toBe("POST");
    expect(preflightCall?.body).toEqual({});
  });

  it("reject: inline confirm + optional reason → POST /reject {reason}; result stays in place", async () => {
    const state: ServerState = {
      inbox: makeInbox({ ready: [makeProposal("prop-a", "先确认交期再排产")] }),
      onPost: (path, body) => {
        if (path === "/evolution/proposals/prop-a/reject") {
          return envelope({
            proposal: { ...makeProposal("prop-a", "先确认交期再排产"), status: "rejected", readyState: "decided" },
            signalId: "sig_rej",
            distilledCaseId: "case_neg_1",
            downgradeLevel: 1,
          });
        }
        return undefined;
      },
    };
    const server = installServer(state);
    const { view } = openGrowth();
    await waitFor(() => {
      expect(within(view.container).getByTestId("sf-growth-title").textContent).toContain("先确认交期再排产");
    });
    fireEvent.click(within(view.container).getByTestId("sf-growth-reject"));
    expect(within(view.container).getByTestId("sf-growth-reject-confirm").textContent).toContain("现有做法保持不变");
    // 未确认前不发请求
    expect(server.calls.filter((call) => call.method === "POST")).toHaveLength(0);
    fireEvent.change(within(view.container).getByTestId("sf-growth-reject-reason"), { target: { value: "交期规则已经变了" } });
    fireEvent.click(within(view.container).getByTestId("sf-growth-reject-confirm-btn"));
    await waitFor(() => {
      expect(within(view.container).getByTestId("sf-growth-result").textContent).toBe("已不采用，保留现状");
    });
    const rejectCall = server.calls.find((call) => call.path === "/evolution/proposals/prop-a/reject");
    expect(rejectCall?.method).toBe("POST");
    expect(rejectCall?.body).toEqual({ reason: "交期规则已经变了" });
    expect(within(view.container).getByTestId("sf-growth-result-detail").textContent).toContain("反例");
  });

  it("snooze: POST /snooze {reason}; result chip offers real preflight recovery", async () => {
    const state: ServerState = {
      inbox: makeInbox({ ready: [makeProposal("prop-a", "先确认交期再排产")] }),
      onPost: (path, body) => {
        if (path === "/evolution/proposals/prop-a/snooze") {
          return envelope({ signalId: "sig_snooze", downgradeLevel: 2 });
        }
        if (path === "/evolution/proposals/prop-a/preflight") {
          return envelope({ ...makeProposal("prop-a", "先确认交期再排产"), readyState: "ready" });
        }
        return undefined;
      },
    };
    const server = installServer(state);
    const { view } = openGrowth();
    await waitFor(() => {
      expect(within(view.container).getByTestId("sf-growth-title").textContent).toContain("先确认交期再排产");
    });
    const snoozeBtn = within(view.container).getByTestId("sf-growth-snooze");
    expect(snoozeBtn.getAttribute("title")).toContain("暂缓后移入稍后处理");
    expect(within(view.container).getByTestId("sf-growth-dock").textContent).toContain(
      "暂缓后移入稍后处理，可再恢复，不会误采纳",
    );
    fireEvent.click(snoozeBtn);
    await waitFor(() => {
      expect(within(view.container).getByTestId("sf-growth-result").textContent).toBe("已暂缓再议");
    });
    const snoozeCall = server.calls.find((call) => call.path === "/evolution/proposals/prop-a/snooze");
    expect(snoozeCall?.method).toBe("POST");
    expect(typeof (snoozeCall?.body as { reason?: unknown }).reason).toBe("string");
    const restore = within(view.container).getByTestId("sf-growth-restore-preflight");
    fireEvent.click(restore);
    await waitFor(() => {
      expect(server.calls.some((call) => call.path === "/evolution/proposals/prop-a/preflight")).toBe(true);
    });
  });

  it("shows a single-bucket empty hint when the ready bucket is empty but brewing has items", async () => {
    const snoozed = makeProposal("prop-brew", "还在核对的提案", {
      readyState: "brewing",
      preflight: {
        passed: false, structureOk: true, sizeOk: true, conflictCount: 0, conflictSummary: null,
        replayTotalCases: 0, replayPassedCases: 0, replayFailedTitles: [], coldStart: false,
        snoozed: true, blockingReason: "已暂缓，等待重新预检",
      },
    });
    installServer({ inbox: makeInbox({ brewing: [snoozed] }) });
    const { view } = openGrowth();
    await waitFor(() => {
      expect(within(view.container).getByTestId("sf-growth-title").textContent).toContain("还在核对的提案");
    });
    // 默认 bucket 自动落到有内容的「暂缓中」；显示真实状态且不提供采用按钮
    expect(within(view.container).getByTestId("sf-growth-bucket-brewing").getAttribute("aria-pressed")).toBe("true");
    expect(within(view.container).getByTestId("sf-growth-dock").textContent).toContain("已暂缓，等待恢复");
    expect(within(view.container).queryByTestId("sf-growth-adopt")).toBeNull();
    const preflight = within(view.container).getByTestId("sf-growth-preflight");
    expect(preflight.textContent).toBe("重新预检");
  });

  it("high-risk approval bucket: switches the dock to 批准/拒绝 and posts /approvals/:id/decide with the real approvalId", async () => {
    const state: ServerState = {
      inbox: makeInbox({ ready: [makeProposal("prop-a", "先确认交期再排产")], highRiskApprovals: [APPROVAL] }),
      onPost: (path, body) => {
        if (path === "/approvals/apr_high_1/decide") {
          state.inbox = makeInbox({ ready: [state.inbox.ready[0]], highRiskApprovals: [] });
          return envelope({ status: "approved", approvalId: "apr_high_1" });
        }
        return undefined;
      },
    };
    const server = installServer(state);
    const { view } = openGrowth();
    await waitFor(() => {
      expect(within(view.container).getByTestId("sf-growth-bucket-approvals").textContent).toContain("1");
    });
    fireEvent.click(within(view.container).getByTestId("sf-growth-bucket-approvals"));
    await waitFor(() => {
      expect(within(view.container).getByTestId("sf-growth-approval-paper")).toBeTruthy();
    });
    expect(within(view.container).getByTestId("sf-growth-title").textContent).toContain(APPROVAL.headline);
    expect(within(view.container).queryByTestId("sf-growth-adopt")).toBeNull();
    fireEvent.click(within(view.container).getByTestId("sf-growth-approval-approve"));
    await waitFor(() => {
      expect(within(view.container).getByTestId("sf-growth-result").textContent).toBe("已批准放行");
    });
    const decideCall = server.calls.find((call) => call.path === "/approvals/apr_high_1/decide");
    expect(decideCall?.method).toBe("POST");
    expect(decideCall?.body).toEqual({ decision: "approved" });
    // 结果留在原审批上
    expect(within(view.container).getByTestId("sf-growth-title").textContent).toContain(APPROVAL.headline);
  });
});

// ── C. 当场出题：自己出一题（真存题）与登记试用结果 ──────────────────────────────
describe("当场出题 · 真存测试题与登记试用结果", () => {
  it("saves a self-written case via POST /functions/:id/cases with the exact persisted fields", async () => {
    const state: ServerState = {
      inbox: makeInbox({ ready: [functionProposal("prop-fn", "把配色说明改得更清楚")] }),
      detail: makeDetail(),
      onPost: (path, body) => {
        if (path === "/functions/fn-copy/cases") {
          const added = {
            caseId: "case-new",
            functionId: "fn-copy",
            kind: "golden",
            sourceKind: "manual",
            title: "客户只给了参考图",
            input: {},
            expectedBehavior: "先问清想保留哪一点",
            avoidBehavior: "",
            status: "active",
            createdAt: "2026-12-30T18:00:00.000Z",
          };
          state.detail = { ...state.detail, cases: [...state.detail.cases, added] };
          return envelope(added, 201);
        }
        return undefined;
      },
    };
    const server = installServer(state);
    const { view } = openGrowth();
    await waitFor(() => {
      expect(within(view.container).getByTestId("sf-growth-ask-toggle")).toBeTruthy();
    });
    fireEvent.click(within(view.container).getByTestId("sf-growth-ask-toggle"));
    fireEvent.click(await within(view.container).findByText("正例 · 希望她这样做", {}, { timeout: 8000 }));
    const askTitle = await within(view.container).findByTestId("sf-growth-ask-title", {}, { timeout: 8000 });
    fireEvent.change(askTitle, { target: { value: "客户只给了参考图" } });
    fireEvent.change(within(view.container).getByTestId("sf-growth-ask-expected"), { target: { value: "先问清想保留哪一点" } });
    fireEvent.click(within(view.container).getByTestId("sf-growth-ask-save"));
    await waitFor(() => {
      expect(within(view.container).getByTestId("sf-growth-ask-notice").textContent).toContain("已保存到该职能的测试题集");
    });
    const addCall = server.calls.find((call) => call.path === "/functions/fn-copy/cases");
    expect(addCall?.method).toBe("POST");
    expect(addCall?.body).toEqual({
      kind: "golden",
      sourceKind: "manual",
      title: "客户只给了参考图",
      expectedBehavior: "先问清想保留哪一点",
      avoidBehavior: "",
    });
    // 新题进入题目签并被选中
    await waitFor(() => {
      expect(within(view.container).getByTestId("sf-growth-case-case-new")).toBeTruthy();
    });
    expect(within(view.container).getByTestId("sf-growth-case-case-new").getAttribute("aria-pressed")).toBe("true");
  });

  it("shows the failure message and does not fake success when saving a case fails", async () => {
    const state: ServerState = {
      inbox: makeInbox({ ready: [functionProposal("prop-fn", "把配色说明改得更清楚")] }),
      detail: makeDetail(),
      onPost: (path) => {
        if (path === "/functions/fn-copy/cases") return failEnvelope(400, "INVALID_CASE", "题目内容不完整");
        return undefined;
      },
    };
    installServer(state);
    const { view } = openGrowth();
    await waitFor(() => {
      expect(within(view.container).getByTestId("sf-growth-ask-toggle")).toBeTruthy();
    });
    fireEvent.click(within(view.container).getByTestId("sf-growth-ask-toggle"));
    const askTitle = await within(view.container).findByTestId("sf-growth-ask-title", {}, { timeout: 8000 });
    fireEvent.change(askTitle, { target: { value: "只有标题" } });
    fireEvent.change(within(view.container).getByTestId("sf-growth-ask-expected"), { target: { value: "期望" } });
    fireEvent.click(within(view.container).getByTestId("sf-growth-ask-save"));
    await waitFor(() => {
      expect(within(view.container).getByTestId("sf-growth-ask-error").textContent).toContain("题目内容不完整");
    });
    expect(within(view.container).queryByTestId("sf-growth-ask-notice")).toBeNull();
  });

  it("records a manual trial outcome via POST /functions/:id/outcome and never claims a model ran", async () => {
    const state: ServerState = {
      inbox: makeInbox({ ready: [functionProposal("prop-fn", "把配色说明改得更清楚")] }),
      detail: makeDetail(),
      onPost: (path) => {
        if (path === "/functions/fn-copy/outcome") return envelope({ detail: state.detail, circuitBroken: false, deduplicated: false });
        return undefined;
      },
    };
    const server = installServer(state);
    const { view } = openGrowth();
    await waitFor(() => {
      expect(within(view.container).getByTestId("sf-growth-outcome-toggle")).toBeTruthy();
    });
    fireEvent.click(within(view.container).getByTestId("sf-growth-outcome-toggle"));
    // 版本选项来自关联职能真实 detail.revisions：默认是当前线上 v3（published），草稿 v4 可手动选
    const liveBtn = within(view.container).getByRole("button", { name: "v3 线上" });
    const draftBtn = within(view.container).getByRole("button", { name: "v4 草稿" });
    expect(liveBtn.getAttribute("aria-pressed")).toBe("true");
    expect(draftBtn.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(draftBtn);
    expect(within(view.container).getByRole("button", { name: "v4 草稿" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(within(view.container).getByText("表现不符合预期"));
    fireEvent.change(within(view.container).getByTestId("sf-growth-outcome-note"), { target: { value: "候选版漏问了用途" } });
    fireEvent.click(within(view.container).getByTestId("sf-growth-outcome-save"));
    await waitFor(() => {
      expect(within(view.container).getByTestId("sf-growth-outcome-notice").textContent).toContain(
        "已登记这次试用结果（仅记录，不触发自动模型评分）",
      );
    });
    const outcomeCall = server.calls.find((call) => call.path === "/functions/fn-copy/outcome");
    expect(outcomeCall?.method).toBe("POST");
    expect(outcomeCall?.body).toEqual({ success: false, revisionId: "rev4", note: "候选版漏问了用途" });
  });

  it("unlinked memory proposal shows honest not-linked hints and never calls /cases or /outcome", async () => {
    const plain = makeProposal("prop-plain", "没有关联职能的提案");
    const server = installServer({
      inbox: makeInbox({ ready: [makeProposal("prop-plain", "没有关联职能的提案")] }),
      onPost: (path) => {
        if (path === "/evolution/proposals/prop-plain/reject") {
          return envelope({
            proposal: { ...plain, status: "rejected", readyState: "decided" },
            signalId: "sig_rej_plain",
            downgradeLevel: 1,
          });
        }
        return undefined;
      },
    });
    const { view } = openGrowth();
    await waitFor(() => {
      expect(within(view.container).getByTestId("sf-growth-title").textContent).toContain("没有关联职能的提案");
    });
    expect(within(view.container).queryByTestId("sf-growth-cases")).toBeNull();
    expect(within(view.container).getByTestId("sf-growth-no-cases").textContent).toContain("未关联具体职能，暂无关联测试题与试用记录");
    expect(within(view.container).getByTestId("sf-growth-evidence-card").textContent).toContain("未关联具体职能，暂无关联测试记录");
    expect(within(view.container).queryByTestId("sf-growth-outcome-toggle")).toBeNull();
    expect(within(view.container).queryByTestId("sf-growth-ask-toggle")).toBeNull();
    const callsBefore = server.calls.length;
    fireEvent.click(within(view.container).getByTestId("sf-growth-reject"));
    fireEvent.click(within(view.container).getByTestId("sf-growth-reject-confirm-btn"));
    await waitFor(() => {
      expect(within(view.container).getByTestId("sf-growth-result").textContent).toBe("已不采用，保留现状");
    });
    // 只有裁决自己的 POST（/reject），绝不出现任何 /functions/.../cases 或 /outcome 请求
    const writes = server.calls.slice(callsBefore).filter((call) => call.method !== "GET");
    expect(writes.some((call) => /\/functions\/[^/]+\/(cases|outcome)$/.test(call.path))).toBe(false);
    expect(server.calls.some((call) => /\/functions\/[^/]+\/(cases|outcome)$/.test(call.path))).toBe(false);
  });
});

// ── D. 四原名子签 · 零删减 · 无第二层页签 ───────────────────────────────────────
describe("她的成长 · 四原名子签与零删减承载", () => {
  it("has exactly the four named sub-tabs and no legacy inner tab strip in any embedded panel", async () => {
    installServer({
      inbox: makeInbox({
        ready: [functionProposal("prop-fn", "把配色说明改得更清楚")],
        recentSignals: [
          {
            signalId: "sig_1", kind: "edit_diff", targetKind: "admission", targetId: "prop-fn",
            actor: "owner", summary: "采纳后改了一句", distilledStatus: "distilled",
            distilledCaseId: "case_1", createdAt: "2026-12-30T09:00:00.000Z",
          },
        ],
      }),
      detail: makeDetail(),
    });
    const { view } = openGrowth();
    const subTabs = within(view.container).getAllByRole("tab", { name: /成长舞台|经验分诊|后台批次|成长记录/ });
    expect(subTabs.map((tab) => tab.textContent?.replace(/\d+/g, "").trim())).toEqual([
      "成长舞台",
      "经验分诊",
      "后台批次",
      "成长记录",
    ]);
    expect(subTabs[0]!.getAttribute("aria-selected")).toBe("true");
    expect(within(view.container).queryByRole("tab", { name: /待拍板|分析引擎/ })).toBeNull();

    // 经验分诊：原 triage 工作台（决策队列 + 提案详情 + 采纳/暂缓/拒绝动作）零删减、无第二层页签
    fireEvent.click(within(view.container).getByTestId("sf-growth-tab-triage"));
    const triage = within(view.container).getByTestId("sf-growth-panel-triage");
    await waitFor(() => {
      expect(triage.textContent).toContain("把配色说明改得更清楚");
    });
    expect(triage.querySelectorAll('[role="tab"]').length).toBe(0);
    expect(triage.textContent).toContain("全部");
    expect(triage.querySelector(".ev-desk")).toBeTruthy();
    await waitFor(() => {
      expect(triage.querySelector(".ev-paper")).toBeTruthy();
      expect(triage.textContent).toContain("采纳");
    });
    expect(triage.textContent).not.toContain("分析引擎");

    // 后台批次：AnalysisLab 全量，corpus_triage（历史对话）第一分组主位，无第二层页签
    fireEvent.click(within(view.container).getByTestId("sf-growth-tab-batches"));
    const batches = within(view.container).getByTestId("sf-growth-panel-batches");
    await waitFor(() => {
      expect(batches.querySelector(".ev-workbench")).toBeTruthy();
    });
    expect(batches.querySelectorAll('[role="tab"]').length).toBe(0);
    const navButtons = Array.from(batches.querySelectorAll<HTMLButtonElement>(".ev-workbench nav button"));
    expect(navButtons[0]!.textContent).toContain("历史对话");
    expect(navButtons[0]!.getAttribute("aria-pressed")).toBe("true");
    expect(batches.textContent).toContain("历史对话初筛");
    expect(batches.textContent).toContain("自动初筛历史对话");

    // 成长记录：原进化档案内容内联承载（metrics + 反馈列表）
    fireEvent.click(within(view.container).getByTestId("sf-growth-tab-records"));
    const records = within(view.container).getByTestId("sf-growth-panel-records");
    await waitFor(() => {
      expect(within(records).getByTestId("ev-records-inline")).toBeTruthy();
    });
    expect(records.textContent).toContain("已采纳 2 条");
    expect(records.textContent).toContain("采纳后改了一句");
  });

  it("+ 新建经验 posts a real proposal (kind/title/body) and shows honest result; failure keeps dialog open with alert", async () => {
    let failNext = false;
    const state: ServerState = {
      inbox: makeInbox(),
      onPost: (path, body) => {
        if (path !== "/evolution/proposals") return undefined;
        if (failNext) return failEnvelope(400, "INVALID_PROPOSAL_TITLE", "标题不能为空");
        expect(body).toMatchObject({ kind: "rule", title: "先确认交期再排产", body: "接到急单先问清三件事。" });
        expect((body as { autoPreflight?: unknown }).autoPreflight).toBe(true);
        return envelope(
          { ...makeProposal("prop_new", "先确认交期再排产"), readyState: "brewing", status: "proposed" },
          201,
        );
      },
    };
    const server = installServer(state);
    const { view } = openGrowth();
    const newBtn = within(view.container).getByTestId("sf-growth-new-experience");
    expect(newBtn.textContent).toBe("新建经验");
    fireEvent.click(newBtn);
    const dialog = await screen.findByRole("dialog", { name: "新建经验" });
    fireEvent.click(within(dialog).getByText("经验规则"));
    fireEvent.change(within(dialog).getByTestId("sf-growth-compose-title"), { target: { value: "先确认交期再排产" } });
    fireEvent.change(within(dialog).getByTestId("sf-growth-compose-body"), { target: { value: "接到急单先问清三件事。" } });
    fireEvent.click(within(dialog).getByTestId("sf-growth-compose-submit"));
    await waitFor(() => {
      expect(within(view.container).getByTestId("sf-growth-create-notice").textContent).toContain("已提交经验，等待整理确认");
    });
    const createCall = server.calls.find((call) => call.path === "/evolution/proposals");
    expect(createCall?.method).toBe("POST");
    expect(createCall?.body).toEqual({
      kind: "rule",
      title: "先确认交期再排产",
      body: "接到急单先问清三件事。",
      autoPreflight: true,
    });
    expect(screen.queryByRole("dialog", { name: "新建经验" })).toBeNull();

    // 失败：真实 400 → role=alert、弹窗保留、无成功提示
    failNext = true;
    fireEvent.click(within(view.container).getByTestId("sf-growth-new-experience"));
    const dialog2 = await screen.findByRole("dialog", { name: "新建经验" });
    fireEvent.change(within(dialog2).getByTestId("sf-growth-compose-title"), { target: { value: "失败的提案" } });
    fireEvent.change(within(dialog2).getByTestId("sf-growth-compose-body"), { target: { value: "正文" } });
    fireEvent.click(within(dialog2).getByTestId("sf-growth-compose-submit"));
    await waitFor(() => {
      const err = within(dialog2).getByTestId("sf-growth-compose-error");
      expect(err.getAttribute("role")).toBe("alert");
      expect(err.textContent).toContain("标题不能为空");
    });
    expect(screen.getByRole("dialog", { name: "新建经验" })).toBeTruthy();
  });
});

// ── E. 深链：analysis / proposal ──────────────────────────────────────────────
describe("深链 · analysis 落「后台批次」不弹回、不自动 POST", () => {
  it("navTarget.groupKind lands on 后台批次 with corpus_triage primary; no POST, no dialog; manual switch is never bounced back", async () => {
    const server = installServer({
      inbox: makeInbox({ ready: [makeProposal("prop-a", "先确认交期再排产")] }),
    });
    const onNavTargetHandled = vi.fn();
    const view = render(
      createElement(SheHomePage, { navTarget: { groupKind: "corpus_triage", seq: 11 }, onNavTargetHandled }),
    );
    await waitFor(() => {
      expect(within(view.container).getByTestId("sf-growth-tab-batches").getAttribute("aria-selected")).toBe("true");
    });
    await waitFor(() => {
      const panel = within(view.container).getByTestId("sf-growth-panel-batches");
      expect(panel.querySelector(".ev-engine")).toBeTruthy();
      const navButtons = Array.from(panel.querySelectorAll<HTMLButtonElement>(".ev-workbench nav button"));
      expect(navButtons[0]!.textContent).toContain("历史对话");
      expect(navButtons[0]!.getAttribute("aria-pressed")).toBe("true");
    });
    expect(onNavTargetHandled).toHaveBeenCalledWith(11);
    expect(server.calls.filter((call) => call.method !== "GET")).toHaveLength(0);
    expect(document.querySelector('[role="dialog"][aria-modal="true"]')).toBeNull();

    // 用户手动切回「日常与总控」：同 seq 重渲染 / 清空 prop 均不得把用户拽回后台批次
    fireEvent.click(within(view.container).getByTestId("she-tab-home"));
    expect(within(view.container).getByTestId("she-tab-home").getAttribute("aria-selected")).toBe("true");
    view.rerender(createElement(SheHomePage, { navTarget: { groupKind: "corpus_triage", seq: 11 }, onNavTargetHandled }));
    expect(within(view.container).getByTestId("she-tab-home").getAttribute("aria-selected")).toBe("true");
    view.rerender(createElement(SheHomePage, { navTarget: null, onNavTargetHandled }));
    expect(within(view.container).getByTestId("she-tab-home").getAttribute("aria-selected")).toBe("true");
    expect(within(view.container).getByTestId("she-home-growth").hidden).toBe(true);
  });

  it("legacy analysisNav lands on 后台批次 once; clearing the prop does not bounce the user", async () => {
    const server = installServer({ inbox: makeInbox() });
    const view = render(createElement(SheHomePage, { analysisNav: { groupKind: "corpus_triage", seq: 5 } }));
    await waitFor(() => {
      expect(within(view.container).getByTestId("sf-growth-tab-batches").getAttribute("aria-selected")).toBe("true");
    });
    expect(server.calls.filter((call) => call.method !== "GET")).toHaveLength(0);
    fireEvent.click(within(view.container).getByTestId("she-tab-home"));
    expect(within(view.container).getByTestId("she-tab-home").getAttribute("aria-selected")).toBe("true");
    view.rerender(createElement(SheHomePage, { analysisNav: null }));
    expect(within(view.container).getByTestId("she-tab-home").getAttribute("aria-selected")).toBe("true");
    view.rerender(createElement(SheHomePage, { analysisNav: { groupKind: "corpus_triage", seq: 5 } }));
    expect(within(view.container).getByTestId("she-tab-home").getAttribute("aria-selected")).toBe("true");
  });
});

describe("深链 · proposal 精确选中 / 不存在时如实回报", () => {
  it("legacy requestedProposalId + proposalNavSeq selects the proposal inside 成长舞台 and reports (seq, true)", async () => {
    installServer({
      inbox: makeInbox({ ready: [functionProposal("prop-a", "把配色说明改得更清楚"), makeProposal("prop-b", "先确认交期再排产")] }),
      detail: makeDetail(),
    });
    const onProposalNavResult = vi.fn();
    const view = render(
      createElement(SheHomePage, {
        requestedProposalId: "prop-b",
        proposalNavSeq: 9,
        onProposalNavResult,
      }),
    );
    expect(within(view.container).getByTestId("she-tab-growth").getAttribute("aria-selected")).toBe("true");
    await waitFor(() => {
      expect(onProposalNavResult).toHaveBeenCalledWith(9, true);
    });
    expect(within(view.container).getByTestId("sf-growth-title").textContent).toContain("先确认交期再排产");
  });

  it("reports false and shows a truthful note when the proposal is missing; no POST", async () => {
    const server = installServer({ inbox: makeInbox({ ready: [makeProposal("prop-a", "先确认交期再排产")] }) });
    const onProposalNavResult = vi.fn();
    const view = render(
      createElement(SheHomePage, { requestedProposalId: "prop_missing", proposalNavSeq: 8, onProposalNavResult }),
    );
    await waitFor(() => {
      expect(onProposalNavResult).toHaveBeenCalledWith(8, false);
    }, { timeout: 5000 });
    expect(onProposalNavResult).toHaveBeenCalledTimes(1);
    expect(within(view.container).getByTestId("sf-growth-nav-note").textContent).toBe("未找到该提案（可能已被处理）");
    expect(server.calls.filter((call) => call.method !== "GET")).toHaveLength(0);
  });

  it("navTarget proposalId selects a brewing proposal in its own bucket and acknowledges the target", async () => {
    const snoozed = makeProposal("prop-brew", "还在核对的提案", { readyState: "brewing" });
    installServer({
      inbox: makeInbox({ ready: [makeProposal("prop-a", "先确认交期再排产")], brewing: [snoozed] }),
    });
    const onNavTargetHandled = vi.fn();
    const onProposalNavResult = vi.fn();
    const view = render(
      createElement(SheHomePage, {
        navTarget: { proposalId: "prop-brew", seq: 12 },
        onNavTargetHandled,
        onProposalNavResult,
      }),
    );
    await waitFor(() => {
      expect(onProposalNavResult).toHaveBeenCalledWith(12, true);
    });
    expect(onNavTargetHandled).toHaveBeenCalledWith(12);
    expect(within(view.container).getByTestId("sf-growth-bucket-brewing").getAttribute("aria-selected")).toBe("true");
    expect(within(view.container).getByTestId("sf-growth-title").textContent).toContain("还在核对的提案");
  });

  it("clearing requestedProposalId after consumption does not change the selected proposal", async () => {
    installServer({
      inbox: makeInbox({ ready: [functionProposal("prop-a", "把配色说明改得更清楚"), makeProposal("prop-b", "先确认交期再排产")] }),
      detail: makeDetail(),
    });
    const view = render(createElement(SheHomePage, { requestedProposalId: "prop-b", proposalNavSeq: 4 }));
    await waitFor(() => {
      expect(within(view.container).getByTestId("sf-growth-title").textContent).toContain("先确认交期再排产");
    });
    view.rerender(createElement(SheHomePage, { requestedProposalId: null, proposalNavSeq: 4 }));
    expect(within(view.container).getByTestId("sf-growth-title").textContent).toContain("先确认交期再排产");
  });
});

// ── F. 顶栏暖金邀约 hook ───────────────────────────────────────────────────────
describe("usePendingEvolutionSummary · 真实计数与最新待拍板 id", () => {
  function HookProbe(props: { enabled?: boolean; onValue?: (value: ReturnType<typeof usePendingEvolutionSummary>) => void }) {
    const value = usePendingEvolutionSummary(props.enabled);
    props.onValue?.(value);
    return createElement("div", { "data-testid": "hook-count" }, String(value.count));
  }

  it("reads counts.pendingDecisions from /overview and ready[0] from /evolution/inbox when count > 0", async () => {
    const server = installServer({
      inbox: makeInbox({ ready: [makeProposal("prop-first", "第一条")] }),
      getHandlers: {
        "/overview": () => envelope({ counts: { pendingDecisions: 5, readyDecisions: 2, memories: 1 } }),
      },
    });
    let latest: ReturnType<typeof usePendingEvolutionSummary> | null = null;
    render(createElement(HookProbe, { onValue: (value) => { latest = value; } }));
    await waitFor(() => {
      expect(latest?.count).toBe(5);
      expect(latest?.latestProposalId).toBe("prop-first");
    });
    expect(server.calls.find((call) => call.path === "/overview")).toBeTruthy();
    expect(server.calls.some((call) => call.path === "/evolution/inbox")).toBe(true);
  });

  it("returns 0/null and never calls inbox when pendingDecisions is 0", async () => {
    const server = installServer({
      inbox: makeInbox({ ready: [makeProposal("prop-first", "第一条")] }),
      getHandlers: {
        "/overview": () => envelope({ counts: { pendingDecisions: 0, readyDecisions: 0, memories: 1 } }),
      },
    });
    let latest: ReturnType<typeof usePendingEvolutionSummary> | null = null;
    render(createElement(HookProbe, { onValue: (value) => { latest = value; } }));
    await waitFor(() => {
      expect(server.calls.some((call) => call.path === "/overview")).toBe(true);
    });
    expect(latest?.count).toBe(0);
    expect(latest?.latestProposalId).toBeNull();
    expect(server.calls.some((call) => call.path === "/evolution/inbox")).toBe(false);
  });

  it("enabled=false issues zero requests", async () => {
    const server = installServer({ inbox: makeInbox() });
    render(createElement(HookProbe, { enabled: false }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(server.calls).toHaveLength(0);
  });

  it("polls no faster than 30s and clears its timer on unmount", async () => {
    expect(PENDING_EVOLUTION_POLL_MS).toBeGreaterThanOrEqual(30_000);
    vi.useFakeTimers();
    try {
      const server = installServer({
        inbox: makeInbox(),
        getHandlers: {
          "/overview": () => envelope({ counts: { pendingDecisions: 0 } }),
        },
      });
      const view = render(createElement(HookProbe, { enabled: true }));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(server.calls.filter((call) => call.path === "/overview").length).toBe(1);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(PENDING_EVOLUTION_POLL_MS - 1000);
      });
      expect(server.calls.filter((call) => call.path === "/overview").length).toBe(1);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(server.calls.filter((call) => call.path === "/overview").length).toBe(2);
      const beforeUnmount = server.calls.length;
      view.unmount();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(PENDING_EVOLUTION_POLL_MS * 3);
      });
      expect(server.calls.length).toBe(beforeUnmount);
    } finally {
      vi.useRealTimers();
    }
  });
});

// ── G. A3 侧舱：看当时那段对话（真实 provenance）与完整对照 ──────────────────────
describe("成长舞台 · A3 侧舱真实来源与宽版完整对照", () => {
  it("loads real provenance (corpus meta.fullText expandable) and shows the memory-proposal full comparison in wide mode", async () => {
    const server = installServer({
      inbox: makeInbox({ ready: [functionProposal("prop-fn", "把配色说明改得更清楚")] }),
      detail: makeDetail(),
      provenance: {
        root: {
          kind: "function",
          id: "fn-copy",
          title: "配色说明 · 一次客户返工",
          excerpt: "当时你说：先把用途问清楚再报色号。",
          timestamp: "2026-12-29T09:00:00.000Z",
        },
        hop1: [
          {
            rel: "derived_from",
            direction: "upstream",
            node: {
              kind: "corpus_segment",
              title: "对话摘录",
              excerpt: "客户：我想要更亮一点的蓝",
              meta: { fullText: "客户：我想要更亮一点的蓝，最好和上次的包装风格接近一点。" },
            },
          },
        ],
        hop2: [],
      },
    });
    const { view } = openGrowth();
    await waitFor(() => {
      expect(within(view.container).getByTestId("sf-growth-open-context")).toBeTruthy();
    });
    fireEvent.click(within(view.container).getByTestId("sf-growth-open-context"));
    const panel = await within(view.container).findByTestId("sf-growth-panel", {}, { timeout: 3000 });
    await waitFor(() => {
      expect(panel.textContent).toContain("当时你说：先把用途问清楚再报色号。");
    });
    expect(panel.textContent).toContain("客户：我想要更亮一点的蓝");
    expect(panel.textContent).toContain("配色说明 · 一次客户返工");
    // S5-L3：只有 corpus_segment 节点的真实 meta.fullText 可展开；function 节点只有 excerpt
    expect(panel.textContent).toContain("客户：我想要更亮一点的蓝，最好和上次的包装风格接近一点。");
    const expanders = within(panel).getAllByTestId("sf-growth-prov-expand");
    expect(expanders.length).toBe(1);
    expect(expanders[0]!.querySelector("summary")?.textContent).toBe("展开完整原话");
    expect(panel.textContent).toContain("当前为节选");
    expect(server.calls.some((call) => call.path === "/provenance/function/fn-copy")).toBe(true);
    // 非阻断侧舱，不叠模态弹窗
    expect(document.querySelector('[role="dialog"][aria-modal="true"]')).toBeNull();
    // 侧舱里切到「完整对照」：记忆准入提案 → 旧做法 vs 真要写入记忆库的正文（不摆无关草稿修订步骤）
    fireEvent.click(within(view.container).getByTestId("sf-growth-open-compare"));
    await waitFor(() => {
      expect(within(view.container).getByTestId("sf-growth-panel").textContent).toContain("她新练的做法（这条提案）");
    });
    const compare = within(view.container).getByTestId("sf-growth-panel").textContent ?? "";
    expect(compare).toContain("记忆准入提案 · 采纳后会写入她的记忆库，不会发布或修改任何职能修订。");
    expect(compare).toContain("当前尚未收录这条做法");
    expect(compare).toContain("把配色说明改得更清楚的正文");
    expect(within(view.container).getByTestId("sf-growth-panel-proposal-body").textContent).toBe("把配色说明改得更清楚的正文");
    expect(compare).not.toContain("读取客户需求与用途");
    expect(compare).not.toContain("给出两套配色并说明适用场景");
    // 任何提案都展示真正会被采纳的 proposal.body
    expect(within(view.container).getByTestId("sf-growth-proposal-body").textContent).toBe("把配色说明改得更清楚的正文");
  });
});

// ── H. S5-H1：记忆准入提案（provenanceKind=function）vs 职能修订提案 ────────────
describe("S5-H1 · 记忆准入提案展示真实正文与记忆写入语义", () => {
  it("shows proposal.body, never an unrelated latest draft revision, and is not gated by its degrade metrics", async () => {
    const memory = linkedMemoryProposal("prop-mem", "配色前先确认用途");
    // 只用后端真实字段（storyCard.provenanceKind/Id），无任何伪造的修订字段
    expect(Object.keys(memory).some((key) => /revision/i.test(key))).toBe(false);
    expect(Object.keys(memory.storyCard).some((key) => /revision/i.test(key))).toBe(false);
    expect(memory.storyCard).toMatchObject({ provenanceKind: "function", provenanceId: "fn-copy" });
    const state: ServerState = {
      inbox: makeInbox({ ready: [memory] }),
      // The linked function carries an UNRELATED latest draft (rev4) with degraded metrics vs live.
      detail: makeDetail({ candidateSuccess: 3 }),
      onPost: (path, body) => {
        if (path === "/evolution/proposals/prop-mem/adopt") {
          expect(body).toEqual({});
          state.inbox = makeInbox({ ready: [] });
          return envelope({
            proposal: { ...memory, status: "published", readyState: "decided", publishedEntryId: "mem_777" },
            publishedEntryId: "mem_777",
            wasEdited: false,
            signalId: "sig_mem",
            distilledCaseId: null,
            redactedCount: 0,
          });
        }
        return undefined;
      },
    };
    const server = installServer(state);
    const { view } = openGrowth();
    await waitFor(() => {
      expect(within(view.container).getByTestId("sf-growth-title").textContent).toContain("配色前先确认用途");
    });
    // 真实类型标签 / 记忆写入语义
    expect(within(view.container).getByTestId("sf-growth-type-tag").textContent).toBe("记忆准入提案");
    expect(within(view.container).getByTestId("sf-growth-proposal-type").textContent).toContain("不会发布或修改任何职能修订");
    // 真正会被采纳的 proposal.body 完整上屏
    expect(within(view.container).getByTestId("sf-growth-proposal-body").textContent).toBe("配色前先确认用途的正文");
    const newFrame = within(view.container).getByTestId("sf-growth-frame-new");
    expect(newFrame.textContent).toContain("记忆准入提案 · 工作经验");
    expect(newFrame.textContent).toContain("配色前先确认用途的正文");
    expect(newFrame.textContent).not.toContain("v4 候选");
    expect(newFrame.textContent).not.toContain("读取客户需求与用途");
    // 主舞台左右两框不出现无关草稿修订的说明/步骤
    const framesText = `${within(view.container).getByTestId("sf-growth-frame-old").textContent ?? ""} ${newFrame.textContent ?? ""}`;
    expect(framesText).not.toContain("补充用途确认，再给两套配色");
    expect(framesText).not.toContain("给出两套配色并说明适用场景");
    // 不被无关草稿的退化指标拦截：无退化警示带、无记分卡行、无风险勾选；关联职能测试工具真实可达
    expect(within(view.container).queryByTestId("sf-growth-degrade-alert")).toBeNull();
    expect(within(view.container).getByTestId("sf-growth-scorecard-card").textContent).toContain("没有职能版本记分卡");
    expect(within(view.container).queryByTestId("sf-growth-risk-ack")).toBeNull();
    const toolkit = await within(view.container).findByTestId("sf-growth-cases", {}, { timeout: 5000 });
    await waitFor(() => {
      expect(toolkit.textContent).toContain("所属职能：配色说明（fn-copy）· 当前线上 v3");
    }, { timeout: 5000 });
    expect(toolkit.textContent).toContain("客户问配色");
    expect(toolkit.textContent).toContain("客户临时改交期");
    // 登记记录在对账栏「测试证据」里按真实修订逐条列出（不属于主对照）
    expect(within(view.container).getByTestId("sf-growth-evidence-card").textContent).toContain(
      "v4 草稿：已登记 10 次（成功 3，失败 7）",
    );
    expect(within(view.container).getByTestId("sf-growth-ask-toggle")).toBeTruthy();
    expect(within(view.container).getByTestId("sf-growth-outcome-toggle")).toBeTruthy();
    expect(toolkit.textContent).not.toContain("补充用途确认，再给两套配色");
    expect(toolkit.textContent).not.toContain("给出两套配色并说明适用场景");
    // 采纳按钮按「记忆写入」语义命名，直接可点（不被无关草稿的退化拦截）
    const adopt = within(view.container).getByTestId("sf-growth-adopt") as HTMLButtonElement;
    expect(adopt.disabled).toBe(false);
    expect(adopt.textContent).toBe("采纳这条经验");
    fireEvent.click(adopt);
    await waitFor(() => {
      expect(within(view.container).getByTestId("sf-growth-result").textContent).toBe("已采纳写入记忆库");
    });
    expect(within(view.container).getByTestId("sf-growth-result-detail").textContent).toContain("mem_777");
    const pageText = view.container.textContent ?? "";
    expect(pageText).not.toContain("已生效");
    expect(pageText).not.toContain("已采用这个做法");
    const adoptCall = server.calls.find((call) => call.path === "/evolution/proposals/prop-mem/adopt");
    expect(adoptCall?.method).toBe("POST");
    expect(adoptCall?.body).toEqual({});
    // 仍停在原提案
    expect(within(view.container).getByTestId("sf-growth-title").textContent).toContain("配色前先确认用途");
  });

  it("binds the test toolkit by the real storyCard.provenanceId only (cases and revision options from /functions/:id)", async () => {
    const proposal = functionProposal("prop-fn", "把配色说明改得更清楚");
    // 没有任何伪造的 target/revision 字段
    expect(Object.keys(proposal).some((key) => /revision/i.test(key))).toBe(false);
    installServer({ inbox: makeInbox({ ready: [proposal] }), detail: makeDetail() });
    const { view } = openGrowth();
    const toolkit = await within(view.container).findByTestId("sf-growth-cases", {}, { timeout: 5000 });
    await waitFor(() => {
      expect(toolkit.textContent).toContain("所属职能：配色说明（fn-copy）· 当前线上 v3");
    }, { timeout: 5000 });
    expect(within(toolkit).getByTestId("sf-growth-case-case-1")).toBeTruthy();
    expect(within(toolkit).getByTestId("sf-growth-case-case-2")).toBeTruthy();
    expect(within(toolkit).getByText("自己出一题")).toBeTruthy();
    expect(within(view.container).getByTestId("sf-growth-outcome-toggle")).toBeTruthy();
    // 关联职能修订只出现在“试用记录/可选版本”里，绝不摆成 A/B 草稿对照
    const newFrameText = within(view.container).getByTestId("sf-growth-frame-new").textContent ?? "";
    expect(newFrameText).toContain("记忆准入提案 · 工作经验");
    expect(newFrameText).not.toContain("v4 草稿");
    expect(newFrameText).not.toContain("v4 候选");
  });

  it("shows a truthful toolkit error and recovers on retry without blocking memory adopt", async () => {
    const state: ServerState = {
      inbox: makeInbox({ ready: [linkedMemoryProposal("prop-fn", "改一下配色步骤")] }),
      // detail intentionally missing → GET /functions/fn-copy returns FUNCTION_NOT_FOUND
    };
    installServer(state);
    const { view } = openGrowth();
    await waitFor(() => {
      expect(within(view.container).getByTestId("sf-growth-title").textContent).toContain("改一下配色步骤");
    });
    const err = await within(view.container).findByTestId("sf-growth-toolkit-error", {}, { timeout: 5000 });
    expect(err.getAttribute("role")).toBe("alert");
    expect(err.textContent).toContain("读取关联职能信息失败：没有这个职能");
    expect(within(view.container).getByTestId("sf-growth-evidence-card").textContent).toContain("读取测试记录失败：没有这个职能");
    expect(within(view.container).queryByTestId("sf-growth-case-case-1")).toBeNull();
    // 关联职能读不到不影响记忆提案本身采纳（不拦、不假报已生效）
    const adopt = within(view.container).getByTestId("sf-growth-adopt") as HTMLButtonElement;
    expect(adopt.disabled).toBe(false);
    expect(adopt.textContent).toBe("采纳这条经验");
    // 重试后真实详情回来 → 测试题工具可用
    state.detail = makeDetail();
    fireEvent.click(within(err).getByText("重试"));
    await waitFor(() => {
      expect(within(view.container).getByTestId("sf-growth-case-case-1")).toBeTruthy();
    }, { timeout: 5000 });
  });

  it("offers outcome revision choices from the real detail.revisions only (online default, draft selectable)", async () => {
    installServer({ inbox: makeInbox({ ready: [functionProposal("prop-fn", "把配色说明改得更清楚")] }), detail: makeDetail() });
    const { view } = openGrowth();
    const toggle = await within(view.container).findByTestId("sf-growth-outcome-toggle", {}, { timeout: 5000 });
    fireEvent.click(toggle);
    const form = within(view.container).getByTestId("sf-growth-outcome-form");
    const revButtons = Array.from(form.querySelectorAll<HTMLButtonElement>('[aria-label="被试用的版本"] button'));
    expect(revButtons.map((b) => b.textContent)).toEqual(["v3 线上", "v4 草稿"]);
    expect(revButtons[0]!.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(revButtons[1]!);
    expect(revButtons[1]!.getAttribute("aria-pressed")).toBe("true");
    expect(revButtons[0]!.getAttribute("aria-pressed")).toBe("false");
  });
});

// ── I. S5-M1：暂缓后重新预检恢复仍停在当前提案 ────────────────────────────────
describe("S5-M1 · 重新预检恢复后仍停在当前提案", () => {
  it("keeps the recovered snoozed proposal selected with the ready notice instead of jumping to the next item", async () => {
    const propA = makeProposal("prop-a", "先确认交期再排产");
    const propB = makeProposal("prop-b", "另一条待拍板提案");
    const state: ServerState = {
      inbox: makeInbox({ ready: [propA, propB] }),
      onPost: (path) => {
        if (path === "/evolution/proposals/prop-a/snooze") {
          state.inbox = makeInbox({ ready: [propB], brewing: [{ ...propA, readyState: "brewing" }] });
          return envelope({ signalId: "sig_snooze", downgradeLevel: 1 });
        }
        if (path === "/evolution/proposals/prop-a/preflight") {
          state.inbox = makeInbox({ ready: [{ ...propA, readyState: "ready" }, propB] });
          return envelope({ ...propA, readyState: "ready" });
        }
        return undefined;
      },
    };
    const server = installServer(state);
    const { view } = openGrowth();
    await waitFor(() => expect(within(view.container).getByTestId("sf-growth-title").textContent).toContain("先确认交期再排产"));
    fireEvent.click(within(view.container).getByTestId("sf-growth-snooze"));
    await waitFor(() => expect(within(view.container).getByTestId("sf-growth-result").textContent).toBe("已暂缓再议"));
    await waitFor(() => expect(within(view.container).queryByTestId("sf-growth-adopt")).toBeNull());
    expect(within(view.container).getByTestId("sf-growth-title").textContent).toContain("先确认交期再排产");
    fireEvent.click(within(view.container).getByTestId("sf-growth-restore-preflight"));
    await waitFor(() => {
      expect(within(view.container).getByTestId("sf-growth-action-notice").textContent).toContain("预检通过，已回到「待你拍板」，可以继续决定。");
    }, { timeout: 6000 });
    // 仍在刚恢复的这条提案上，不跳去“另一条待拍板提案”
    expect(within(view.container).getByTestId("sf-growth-title").textContent).toContain("先确认交期再排产");
    expect(within(view.container).getByTestId("sf-growth-title").textContent).not.toContain("另一条待拍板提案");
    expect(within(view.container).queryByTestId("sf-growth-result")).toBeNull();
    expect(within(view.container).getByTestId("sf-growth-adopt").textContent).toBe("采纳这条经验");
    expect(server.calls.some((call) => call.path === "/evolution/proposals/prop-a/preflight")).toBe(true);
  });

  it("brewing → ready recovery switches to the ready bucket but keeps the same proposal", async () => {
    const snoozed = makeProposal("prop-brew", "还在核对的提案", { readyState: "brewing" });
    const state: ServerState = {
      inbox: makeInbox({ brewing: [snoozed] }),
      onPost: (path) => {
        if (path === "/evolution/proposals/prop-brew/preflight") {
          state.inbox = makeInbox({ ready: [{ ...snoozed, readyState: "ready" }] });
          return envelope({ ...snoozed, readyState: "ready" });
        }
        return undefined;
      },
    };
    installServer(state);
    const { view } = openGrowth();
    await waitFor(() => expect(within(view.container).getByTestId("sf-growth-title").textContent).toContain("还在核对的提案"));
    fireEvent.click(within(view.container).getByTestId("sf-growth-preflight"));
    await waitFor(() => {
      expect(within(view.container).getByTestId("sf-growth-action-notice").textContent).toContain("预检通过");
    }, { timeout: 6000 });
    expect(within(view.container).getByTestId("sf-growth-bucket-ready").getAttribute("aria-pressed")).toBe("true");
    expect(within(view.container).getByTestId("sf-growth-title").textContent).toContain("还在核对的提案");
    expect(within(view.container).getByTestId("sf-growth-adopt").textContent).toBe("采纳这条经验");
  });
});

// ── J. S5-M2：登记试用结果的 revisionId 随提案切换重置 ───────────────────────
describe("S5-M2 · 登记试用结果的 revisionId 随提案切换重置", () => {
  it("switches to the new proposal's own linked function revisions and never carries the previous function's revisionId", async () => {
    const detailA = makeDetail();
    const detailB = makeDetail();
    detailB.functionId = "fn-other";
    detailB.name = "交期评估";
    detailB.currentRevisionId = "rev7";
    detailB.revision = 8;
    detailB.revisions = detailB.revisions.map((rev: any, index: number) => ({
      ...rev,
      functionId: "fn-other",
      revisionId: index === 0 ? "rev7" : "rev8",
      revision: index === 0 ? 7 : 8,
    }));
    const proposalB = functionProposal("prop-b", "交期经验（关联交期职能）", {
      storyCard: {
        ...functionProposal("prop-b", "交期经验（关联交期职能）").storyCard,
        provenanceKind: "function",
        provenanceId: "fn-other",
      },
    });
    const serverState: ServerState = {
      inbox: makeInbox({
        ready: [functionProposal("prop-a", "配色经验（关联配色职能）"), proposalB],
      }),
      detail: detailA,
      details: { "fn-other": detailB },
      onPost: (path) => {
        if (path === "/functions/fn-copy/outcome") return envelope({ detail: detailA, circuitBroken: false, deduplicated: false });
        if (path === "/functions/fn-other/outcome") return envelope({ detail: detailB, circuitBroken: false, deduplicated: false });
        return undefined;
      },
    };
    const server = installServer(serverState);
    const { view } = openGrowth();
    await waitFor(() => expect(within(view.container).getByTestId("sf-growth-title").textContent).toContain("配色经验（关联配色职能）"));
    fireEvent.click(await within(view.container).findByTestId("sf-growth-outcome-toggle", {}, { timeout: 5000 }));
    // 第 1 条提案默认绑定它关联职能的当前线上修订 rev3，并可手动改选草稿 rev4
    expect(within(view.container).getByRole("button", { name: "v3 线上" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(within(view.container).getByRole("button", { name: "v4 草稿" }));
    expect(within(view.container).getByRole("button", { name: "v4 草稿" }).getAttribute("aria-pressed")).toBe("true");
    // 切换到第 2 条提案（关联 fn-other）：表单重置，重新打开默认绑定 fn-other 自己的线上修订 rev7
    fireEvent.click(within(view.container).getByTestId("sf-growth-next"));
    await waitFor(() => expect(within(view.container).getByTestId("sf-growth-title").textContent).toContain("交期经验（关联交期职能）"));
    expect(within(view.container).queryByTestId("sf-growth-outcome-form")).toBeNull();
    fireEvent.click(await within(view.container).findByTestId("sf-growth-outcome-toggle", {}, { timeout: 5000 }));
    await waitFor(() => {
      expect(within(view.container).getByRole("button", { name: "v7 线上" })).toBeTruthy();
    }, { timeout: 5000 });
    expect(within(view.container).getByRole("button", { name: "v7 线上" }).getAttribute("aria-pressed")).toBe("true");
    // 上一职能的修订按钮绝不残留
    expect(within(view.container).queryByRole("button", { name: "v4 草稿" })).toBeNull();
    expect(within(view.container).queryByRole("button", { name: "v3 线上" })).toBeNull();
    expect(within(view.container).getByRole("button", { name: "v8 草稿" })).toBeTruthy();
    fireEvent.click(within(view.container).getByText("表现不符合预期"));
    fireEvent.change(within(view.container).getByTestId("sf-growth-outcome-note"), { target: { value: "这一步没接上" } });
    fireEvent.click(within(view.container).getByTestId("sf-growth-outcome-save"));
    await waitFor(() => {
      expect(within(view.container).getByTestId("sf-growth-outcome-notice").textContent).toContain("已登记这次试用结果");
    });
    const outcomeCalls = server.calls.filter((call) => call.path.endsWith("/outcome"));
    expect(outcomeCalls).toHaveLength(1);
    expect(outcomeCalls[0]!.path).toBe("/functions/fn-other/outcome");
    expect(outcomeCalls[0]!.body).toEqual({ success: false, revisionId: "rev7", note: "这一步没接上" });
    expect(server.calls.some((call) => call.path === "/functions/fn-copy/outcome")).toBe(false);
    // 切回第 1 条提案后默认回到它自己的 rev3（不残留 rev7/rev8）
    fireEvent.click(within(view.container).getByTestId("sf-growth-prev"));
    await waitFor(() => expect(within(view.container).getByTestId("sf-growth-title").textContent).toContain("配色经验（关联配色职能）"));
    fireEvent.click(await within(view.container).findByTestId("sf-growth-outcome-toggle", {}, { timeout: 5000 }));
    await waitFor(() => {
      expect(within(view.container).getByRole("button", { name: "v3 线上" }).getAttribute("aria-pressed")).toBe("true");
    }, { timeout: 5000 });
    expect(within(view.container).queryByRole("button", { name: "v7 线上" })).toBeNull();
  });
});

// ── K. S5-M3：隐藏的成长舞台不吞 Escape ──────────────────────────────────────
describe("S5-M3 · 隐藏的成长舞台不吞 Escape", () => {
  it("closes the A3 panel while inactive so a hidden InspectionPanel never consumes Escape, and restores it when active again", async () => {
    installServer({ inbox: makeInbox({ ready: [makeProposal("prop-a", "先确认交期再排产")] }) });
    const view = render(createElement(LegacyGrowthHarness, { isActive: true }));
    await waitFor(() => expect(within(view.container).getByTestId("sf-growth-open-context")).toBeTruthy());
    fireEvent.click(within(view.container).getByTestId("sf-growth-open-context"));
    await within(view.container).findByTestId("sf-growth-panel", {}, { timeout: 3000 });
    view.rerender(createElement(LegacyGrowthHarness, { isActive: false }));
    await waitFor(() => {
      const panel = document.querySelector('[data-sf-side-panel="inspect"]');
      expect(panel === null || panel.getAttribute("data-state") === "closed").toBe(true);
    });
    const esc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    window.dispatchEvent(esc);
    expect(esc.defaultPrevented).toBe(false);
    view.rerender(createElement(LegacyGrowthHarness, { isActive: true }));
    await within(view.container).findByTestId("sf-growth-panel", {}, { timeout: 3000 });
  });
});

// ── L. S5-M4：成长子签保活（改一句草稿切走再回来还在） ──────────────────────────
describe("S5-M4 · 成长子签保活与隐藏子签不消费按键", () => {
  it("keeps the triage inline edit draft across sub-tabs and ignores its shortcuts while hidden", async () => {
    const server = installServer({
      inbox: makeInbox({ ready: [makeProposal("prop-a", "先确认交期再排产")] }),
    });
    const { view } = openGrowth();
    fireEvent.click(within(view.container).getByTestId("sf-growth-tab-triage"));
    const triage = within(view.container).getByTestId("sf-growth-panel-triage");
    await waitFor(() => expect(triage.querySelector(".ev-paper")).toBeTruthy(), { timeout: 5000 });
    fireEvent.click(within(triage).getByRole("button", { name: /修订/ }));
    const titleInput = (await within(triage).findByLabelText("修订标题", {}, { timeout: 4000 })) as HTMLInputElement;
    const bodyInput = (await within(triage).findByLabelText(/修订正文/, {}, { timeout: 4000 })) as HTMLTextAreaElement;
    fireEvent.change(titleInput, { target: { value: "改一句：先确认交期再排产" } });
    fireEvent.change(bodyInput, { target: { value: "改一句后的正文内容" } });
    expect(titleInput.value).toBe("改一句：先确认交期再排产");
    // 切到后台批次：分诊面板不卸载，只是 hidden + isActive=false
    fireEvent.click(within(view.container).getByTestId("sf-growth-tab-batches"));
    expect(triage.hidden).toBe(true);
    const batches = within(view.container).getByTestId("sf-growth-panel-batches");
    await waitFor(() => expect(batches.querySelector(".ev-workbench")).toBeTruthy(), { timeout: 5000 });
    const writesBefore = server.calls.filter((call) => call.method !== "GET").length;
    // 隐藏的分诊不得再响应快捷键（r 拒绝 / s 暂缓 / e 修订）
    fireEvent.keyDown(window, { key: "r" });
    fireEvent.keyDown(window, { key: "s" });
    expect(server.calls.filter((call) => call.method !== "GET").length).toBe(writesBefore);
    expect(document.querySelector('[data-sf-portal-kind="glass-dialog"]')).toBeNull();
    // 切回经验分诊：仍在编辑态，草稿原样保留
    fireEvent.click(within(view.container).getByTestId("sf-growth-tab-triage"));
    expect(triage.hidden).toBe(false);
    const titleAfter = within(triage).getByLabelText("修订标题") as HTMLInputElement;
    const bodyAfter = within(triage).getByLabelText(/修订正文/) as HTMLTextAreaElement;
    expect(titleAfter.value).toBe("改一句：先确认交期再排产");
    expect(bodyAfter.value).toBe("改一句后的正文内容");
    expect(server.calls.filter((call) => call.method !== "GET")).toHaveLength(0);
  });
});

// ── M. S5-M5：proposal 深链在新鲜缓存未命中时先强制重拉 ───────────────────────
describe("S5-M5 · proposal 深链遇新鲜缓存未命中先强制重拉", () => {
  it("shows 正在定位提案…, forces a real inbox revalidation, then finds a just-ready proposal (no false not-found)", async () => {
    let inboxCalls = 0;
    let releaseSecond: (() => void) | null = null;
    const oldInbox = makeInbox();
    const newInbox = makeInbox({ ready: [makeProposal("prop-new", "刚送来的新提案")] });
    const server = installServer({
      inbox: oldInbox,
      getHandlers: {
        "/evolution/inbox": () => {
          inboxCalls += 1;
          if (inboxCalls === 1) return envelope(oldInbox);
          return new Promise<Response>((resolve) => {
            releaseSecond = () => resolve(envelope(newInbox));
          });
        },
      },
    });
    const onProposalNavResult = vi.fn();
    const view = render(createElement(SheHomePage, { onProposalNavResult }));
    fireEvent.click(within(view.container).getByTestId("she-tab-growth"));
    await waitFor(() => expect(within(view.container).getByTestId("sf-growth-empty")).toBeTruthy());
    expect(inboxCalls).toBe(1);
    // 缓存仍是新鲜的（10s 内），后端刚新增一条 ready 提案 → 深链到来
    view.rerender(createElement(SheHomePage, { requestedProposalId: "prop-new", proposalNavSeq: 15, onProposalNavResult }));
    await waitFor(() => {
      expect(within(view.container).getByTestId("sf-growth-locating").textContent).toContain("正在定位提案…");
    }, { timeout: 4000 });
    expect(inboxCalls).toBe(2);
    expect(onProposalNavResult).not.toHaveBeenCalled();
    expect(within(view.container).queryByTestId("sf-growth-nav-note")).toBeNull();
    // 强制重拉结果回来：找到并精确选中，只回报一次 true
    releaseSecond?.();
    await waitFor(() => {
      expect(onProposalNavResult).toHaveBeenCalledWith(15, true);
    }, { timeout: 5000 });
    expect(within(view.container).getByTestId("sf-growth-title").textContent).toContain("刚送来的新提案");
    expect(onProposalNavResult).not.toHaveBeenCalledWith(15, false);
    expect(onProposalNavResult).toHaveBeenCalledTimes(1);
    expect(server.calls.filter((call) => call.method !== "GET")).toHaveLength(0);
  });
});

// ── N. S5-M7 / 空 proposalId 深链 / S5-L3 / S5-L4 ──────────────────────────────
describe("S5-M7 · 暖金 hook 口径（count 含暂缓，latestProposalId 可为 null）", () => {
  function HookProbe(props: { onValue?: (value: ReturnType<typeof usePendingEvolutionSummary>) => void }) {
    const value = usePendingEvolutionSummary(true);
    props.onValue?.(value);
    return createElement("div", { "data-testid": "m7-count" }, String(value.count));
  }

  it("reports count>0 with latestProposalId=null when pending items are only brewing (no ready proposal to deep-link)", async () => {
    const server = installServer({
      inbox: makeInbox({ brewing: [makeProposal("prop-brew", "暂缓的提案", { readyState: "brewing" })] }),
      getHandlers: {
        "/overview": () => envelope({ counts: { pendingDecisions: 3, readyDecisions: 0, memories: 0 } }),
      },
    });
    let latest: ReturnType<typeof usePendingEvolutionSummary> | null = null;
    render(createElement(HookProbe, { onValue: (value) => { latest = value; } }));
    await waitFor(() => expect(latest?.count).toBe(3));
    expect(latest?.latestProposalId).toBeNull();
    expect(server.calls.some((call) => call.path === "/evolution/inbox")).toBe(true);
  });
});

describe("空 proposalId 深链落成长舞台默认列表", () => {
  it("navTarget with empty proposalId lands on the default growth stage list without reporting not-found or focusing", async () => {
    const server = installServer({
      inbox: makeInbox({ brewing: [makeProposal("prop-brew", "暂缓的提案", { readyState: "brewing" })] }),
    });
    const onNavTargetHandled = vi.fn();
    const onProposalNavResult = vi.fn();
    const view = render(
      createElement(SheHomePage, {
        navTarget: { proposalId: "", seq: 31 },
        onNavTargetHandled,
        onProposalNavResult,
      }),
    );
    await waitFor(() => {
      expect(within(view.container).getByTestId("sf-growth-bucket-brewing").getAttribute("aria-selected")).toBe("true");
    });
    expect(onNavTargetHandled).toHaveBeenCalledWith(31);
    expect(onProposalNavResult).not.toHaveBeenCalled();
    expect(within(view.container).queryByTestId("sf-growth-nav-note")).toBeNull();
    expect(within(view.container).queryByTestId("sf-growth-locating")).toBeNull();
    await waitFor(() => expect(within(view.container).getByTestId("sf-growth-title").textContent).toContain("暂缓的提案"));
    expect(server.calls.filter((call) => call.method !== "GET")).toHaveLength(0);
  });
});

describe("S5-L3 · memory 节点无 meta.fullText 时如实显示节选并标注", () => {
  it("shows a memory old rule's real excerpt with a 节选 label and never fabricates a full text (meta only has scope/kind/aiVisible)", async () => {
    const oldExcerpt = "旧规则节选（前 220 字）：先确认预算，再给两套方案。";
    installServer({
      inbox: makeInbox({ ready: [makeProposal("prop-old", "先确认预算再给方案", { supersedesEntryId: "mem_old" })] }),
      getHandlers: {
        "/provenance/memory/mem_old": () => envelope({
          root: {
            kind: "memory",
            id: "mem_old",
            title: "旧的预算确认规则",
            excerpt: oldExcerpt,
            meta: { scope: "org:1", kind: "rule", aiVisible: true },
          },
          hop1: [],
          hop2: [],
        }),
      },
    });
    const { view } = openGrowth();
    await waitFor(
      () => expect(within(view.container).getByTestId("sf-growth-old-rule").textContent).toBe(oldExcerpt),
      { timeout: 5000 },
    );
    const oldFrame = within(view.container).getByTestId("sf-growth-frame-old");
    expect(oldFrame.textContent).toContain("旧的预算确认规则");
    expect(within(view.container).getByTestId("sf-growth-old-rule-excerpt").textContent).toContain("节选（前 220 字）");
    // 没有伪造的全文被塞进页面
    expect(oldFrame.textContent).not.toContain("旧规则完整正文");
    // 侧舱「完整对照」同样如实标注节选
    await waitFor(() => expect(within(view.container).getByTestId("sf-growth-open-compare")).toBeTruthy());
    fireEvent.click(within(view.container).getByTestId("sf-growth-open-compare"));
    const panel = await within(view.container).findByTestId("sf-growth-panel", {}, { timeout: 3000 });
    expect(within(panel).getByTestId("sf-growth-panel-old-rule").textContent).toBe(oldExcerpt);
    expect(within(panel).getByTestId("sf-growth-panel-old-rule-excerpt").textContent).toContain("节选（前 220 字）");
  });

  it("renders a memory provenance node quote with excerpt and 节选 footer (no expander, no fabricated full text)", async () => {
    const memoryGraph = {
      root: {
        kind: "memory",
        id: "mem_old",
        title: "旧的预算确认规则",
        excerpt: "旧规则节选内容：先确认预算。",
        meta: { scope: "org:1", kind: "rule", aiVisible: true },
      },
      hop1: [],
      hop2: [],
    };
    installServer({
      inbox: makeInbox({ ready: [makeProposal("prop-old", "先确认预算再给方案", { supersedesEntryId: "mem_old" })] }),
      provenance: memoryGraph,
      getHandlers: { "/provenance/memory/mem_old": () => envelope(memoryGraph) },
    });
    const { view } = openGrowth();
    await waitFor(() => expect(within(view.container).getByTestId("sf-growth-open-context")).toBeTruthy());
    fireEvent.click(within(view.container).getByTestId("sf-growth-open-context"));
    const panel = await within(view.container).findByTestId("sf-growth-panel", {}, { timeout: 3000 });
    await waitFor(() => {
      expect(panel.textContent).toContain("旧规则节选内容：先确认预算。");
    }, { timeout: 5000 });
    // memory 节点没有 fullText：不出现展开全文/伪造全文，引用块标「节选」
    expect(within(panel).queryByTestId("sf-growth-prov-expand")).toBeNull();
    expect(panel.textContent).toContain("节选");
    expect(panel.textContent).not.toContain("旧规则完整正文");
  });
});

describe("S5-L4 · 子签角标不把截断窗口当真实总数", () => {
  it("shows 60+ when the ready window is full (SQL LIMIT 60)", async () => {
    const many = Array.from({ length: 60 }, (_, i) => makeProposal(`prop-${i}`, `提案 ${i}`));
    installServer({ inbox: makeInbox({ ready: many }) });
    const { view } = openGrowth();
    await waitFor(() => {
      expect(within(view.container).getByTestId("sf-growth-tab-count-stage").textContent).toBe("60+");
    });
    expect(within(view.container).getByTestId("sf-growth-tab-count-triage").textContent).toBe("60+");
  });
});

// ── R. R2-NEW-2：预检通过后列表同步失败 → 明确可重试错误态，不重发 preflight ───────────
describe("R2-NEW-2 · 预检成功后列表同步失败有明确错误态与重试同步", () => {
  it("shows a truthful sync-failure alert with a retry button, never stays stuck on syncing, and retries only the inbox read", async () => {
    const propA = makeProposal("prop-a", "先确认交期再排产");
    const propB = makeProposal("prop-b", "另一条待拍板提案");
    let failInbox = false;
    let failedOnce = false;
    let inboxReadsAfterPreflight = 0;
    const state: ServerState = {
      inbox: makeInbox({ ready: [propA, propB] }),
      onPost: (path) => {
        if (path === "/evolution/proposals/prop-a/snooze") {
          state.inbox = makeInbox({ ready: [propB], brewing: [{ ...propA, readyState: "brewing" }] });
          return envelope({ signalId: "sig_snooze", downgradeLevel: 1 });
        }
        if (path === "/evolution/proposals/prop-a/preflight") {
          state.inbox = makeInbox({ ready: [{ ...propA, readyState: "ready" }, propB] });
          failInbox = true;
          failedOnce = false;
          return envelope({ ...propA, readyState: "ready" });
        }
        return undefined;
      },
      getHandlers: {
        "/evolution/inbox": () => {
          if (failInbox) {
            inboxReadsAfterPreflight += 1;
            if (!failedOnce) {
              failedOnce = true;
              return failEnvelope(500, "INBOX_READ_FAILED", "列表暂时读不出来");
            }
            failInbox = false;
          }
          return envelope(state.inbox);
        },
      },
    };
    const server = installServer(state);
    const { view } = openGrowth();
    await waitFor(() => {
      expect(within(view.container).getByTestId("sf-growth-title").textContent).toContain("先确认交期再排产");
    });
    fireEvent.click(within(view.container).getByTestId("sf-growth-snooze"));
    await waitFor(() => {
      expect(within(view.container).getByTestId("sf-growth-result").textContent).toBe("已暂缓再议");
    });
    fireEvent.click(within(view.container).getByTestId("sf-growth-restore-preflight"));
    // 预检成功（ready），但随后的 inbox 同步失败 → 明确的可重试错误态，不永久卡「正在同步回…」
    const err = await within(view.container).findByTestId("sf-growth-recovery-error", {}, { timeout: 6000 });
    expect(err.getAttribute("role")).toBe("alert");
    expect(err.textContent).toContain("预检已通过，但列表同步失败（列表暂时读不出来）");
    expect(err.textContent).toContain("可点击重试同步");
    expect(within(err).getByTestId("sf-growth-recovery-retry").textContent).toBe("重试同步");
    expect(within(view.container).queryByTestId("sf-growth-action-notice")).toBeNull();
    expect(within(view.container).queryByText(/正在同步回/)).toBeNull();
    // 不自动跳走当前提案：仍停在刚预检的这条，不出现未处理决策按钮
    expect(within(view.container).getByTestId("sf-growth-title").textContent).toContain("先确认交期再排产");
    expect(within(view.container).getByTestId("sf-growth-title").textContent).not.toContain("另一条待拍板提案");
    expect(within(view.container).queryByTestId("sf-growth-adopt")).toBeNull();
    // 点「重试同步」→ 只重发 GET /evolution/inbox，不重复 POST preflight
    fireEvent.click(within(view.container).getByTestId("sf-growth-recovery-retry"));
    await waitFor(() => {
      expect(within(view.container).getByTestId("sf-growth-action-notice").textContent).toContain(
        "预检通过，已回到「待你拍板」，可以继续决定。",
      );
    }, { timeout: 6000 });
    expect(within(view.container).queryByTestId("sf-growth-recovery-error")).toBeNull();
    expect(within(view.container).queryByTestId("sf-growth-result")).toBeNull();
    expect(within(view.container).getByTestId("sf-growth-title").textContent).toContain("先确认交期再排产");
    expect(within(view.container).getByTestId("sf-growth-adopt").textContent).toBe("采纳这条经验");
    expect(within(view.container).getByTestId("sf-growth-adopt").hasAttribute("disabled")).toBe(false);
    expect(server.calls.filter((call) => call.path === "/evolution/proposals/prop-a/preflight")).toHaveLength(1);
    expect(inboxReadsAfterPreflight).toBe(2);
  });
});

// ── S. R2-NEW-3：proposalId 缺失/undefined/null 边界同样落成长舞台默认列表 ───────────
describe("R2-NEW-3 · proposalId 缺失边界落「她的成长 → 成长舞台」默认列表", () => {
  it("treats navTarget proposalId undefined or null (without other explicit view fields) as the default growth stage list, never as not-found", async () => {
    installServer({
      inbox: makeInbox({ brewing: [makeProposal("prop-brew", "暂缓中的经验提案", { readyState: "brewing" })] }),
    });
    const onNavTargetHandled = vi.fn();
    const onProposalNavResult = vi.fn();
    const view = render(
      createElement(SheHomePage, {
        navTarget: { proposalId: undefined as unknown as string, seq: 33 },
        onNavTargetHandled,
        onProposalNavResult,
      }),
    );
    expect(within(view.container).getByTestId("she-tab-growth").getAttribute("aria-selected")).toBe("true");
    await waitFor(() => {
      expect(onNavTargetHandled).toHaveBeenCalledWith(33);
    });
    await waitFor(() => expect(within(view.container).getByTestId("sf-growth-bucket-brewing").getAttribute("aria-selected")).toBe("true"));
    expect(onProposalNavResult).not.toHaveBeenCalled();
    expect(within(view.container).queryByTestId("sf-growth-nav-note")).toBeNull();
    expect(within(view.container).queryByTestId("sf-growth-locating")).toBeNull();
    await waitFor(() => {
      expect(within(view.container).getByTestId("sf-growth-title").textContent).toContain("暂缓中的经验提案");
    });
    // proposalId: null（无其它明确视图字段）也落成长舞台默认列表
    onNavTargetHandled.mockClear();
    view.rerender(
      createElement(SheHomePage, {
        navTarget: { proposalId: null as unknown as string, seq: 34 },
        onNavTargetHandled,
        onProposalNavResult,
      }),
    );
    await waitFor(() => {
      expect(onNavTargetHandled).toHaveBeenCalledWith(34);
    });
    await waitFor(() => expect(within(view.container).getByTestId("sf-growth-bucket-brewing").getAttribute("aria-selected")).toBe("true"));
    expect(within(view.container).queryByTestId("sf-growth-nav-note")).toBeNull();
    expect(within(view.container).queryByTestId("sf-growth-locating")).toBeNull();
    expect(onProposalNavResult).not.toHaveBeenCalled();
    // 带其它明确视图字段（subTab/growthView）时不被「无 proposalId」分支劫持
    onNavTargetHandled.mockClear();
    view.rerender(
      createElement(SheHomePage, {
        navTarget: { subTab: "growth", growthView: "batches", proposalId: undefined as unknown as string, seq: 35 },
        onNavTargetHandled,
        onProposalNavResult,
      }),
    );
    await waitFor(() => {
      expect(within(view.container).getByTestId("sf-growth-tab-batches").getAttribute("aria-selected")).toBe("true");
    });
    expect(onNavTargetHandled).toHaveBeenCalledWith(35);
    expect(onProposalNavResult).not.toHaveBeenCalled();
  });
});
