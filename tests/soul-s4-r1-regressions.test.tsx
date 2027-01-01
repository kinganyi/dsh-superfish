// @vitest-environment jsdom
/**
 * S4 R1 regression suite — one or more assertions for every High/Medium/Low
 * finding in reviews/soul-s4-blind-kimi.md (K-01 .. K-20).
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LivePartnersPage } from "../src/client/components/partners/index.ts";
import {
  mapPoliciesForBot,
  mapScorecard,
  scopeLabel,
} from "../src/client/components/partners/livePartnersMapper.ts";
import { computeCriteriaChanges, type FunctionDraftState, type PartnerDef } from "../src/client/components/partners/model.ts";
import { effectiveAvatarFor } from "../src/client/components/partners/PartnerAvatar.tsx";
import { clearSuperfishCache } from "../src/client/cache.ts";
import {
  attachDraftToDesign,
  callsOf,
  createMockServer,
  makeRevision,
  makeStep,
  type MockState,
} from "./soul-s4-fixtures.ts";

class MemStorage implements Storage {
  private readonly map = new Map<string, string>();
  get length() {
    return this.map.size;
  }
  clear() {
    this.map.clear();
  }
  getItem(key: string) {
    return this.map.get(key) ?? null;
  }
  key(index: number) {
    return [...this.map.keys()][index] ?? null;
  }
  removeItem(key: string) {
    this.map.delete(key);
  }
  setItem(key: string, value: string) {
    this.map.set(key, String(value));
  }
}
vi.stubGlobal("localStorage", new MemStorage());

const noop = (): void => undefined;

beforeEach(() => {
  localStorage.clear();
  clearSuperfishCache();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.stubGlobal("localStorage", new MemStorage());
});

async function openRevision(): Promise<void> {
  fireEvent.click(await screen.findByTestId("partner-rev-designer"));
  await screen.findByTestId("revision-workshop");
}
async function openDetail(): Promise<void> {
  fireEvent.click(await screen.findByTestId("partner-open-designer"));
  await screen.findByTestId("lens-detail-view");
}

describe("S4 R1 regressions — data truth, diff, AI and human gate", () => {
  it("K-01. 未发布/新建职能绝不显示成「线上 v1（已发布对照）」；首次发布人门基线为空", async () => {
    const { state, install } = createMockServer();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const detail = state.details["fn-design"]!;
    const draft = makeRevision({
      revisionId: "rev-draft-1",
      functionId: "fn-design",
      revision: 1,
      status: "draft",
      body: "新建草稿正文",
      steps: [
        makeStep({
          stepId: "draft_step_1",
          ordinal: 1,
          title: "新建步骤",
          instruction: "写清楚",
          acceptance: "新步骤验收标准",
          evidenceRequired: true,
        }),
      ],
      predictionJson: { summary: "新预期", criteriaSummary: "新总体验收标准" },
      contextJson: { covers: [], doesNotCover: [] },
    });
    // Real createFunction semantics: current_revision_id points at a draft revision.
    detail.revisions = [draft];
    detail.currentRevisionId = "rev-draft-1";
    detail.revision = 1;
    detail.status = "draft";
    detail.body = draft.body ?? "";
    detail.steps = draft.steps ?? [];
    detail.cases = [];
    state.details["fn-eng"] = { ...state.details["fn-eng"]!, revisions: state.details["fn-eng"]!.revisions };
    install();
    render(<LivePartnersPage onOpenSheHome={noop} />);
    await openRevision();
    const online = screen.getByTestId("version-online") as HTMLButtonElement;
    expect(online.disabled).toBe(true);
    expect(online.textContent).toBe("线上版（尚未发布）");
    expect(screen.getByTestId("version-draft").textContent).toContain("草稿 v1");
    expect(screen.getByTestId("workshop-status").textContent).not.toContain("已发布");
    // No fake published snapshot: the first publish gate diffs against an empty baseline.
    fireEvent.click(screen.getByTestId("main-tab-review"));
    expect(screen.getByTestId("preflight-criteria-old-0").textContent).toBe("");
    expect(screen.getByTestId("preflight-criteria-new-0").textContent).toBe("新总体验收标准");
    const preflight = screen.getByTestId("preflight-panel");
    expect(preflight.textContent).toContain("草稿 v1 对照线上");
    expect(preflight.textContent).toContain("（尚未发布）");
    fireEvent.click(screen.getByTestId("submit-publish-btn"));
    await screen.findByTestId("publish-gate");
    expect(screen.getByTestId("criteria-old").textContent).toBe("");
    expect(screen.getByTestId("criteria-new").textContent).toBe("新总体验收标准");
    fireEvent.click(screen.getByTestId("gate-edit-more"));
    fireEvent.click(screen.getByTestId("back-to-detail"));
    const card = await screen.findByTestId("fn-card-fn-design");
    expect(card.textContent).not.toContain("已发布");
    expect(card.textContent).not.toContain("线上 v");
    const badgeTexts = [...card.querySelectorAll(".sfp-fn-tags .sfp-status-tag")].map((el) =>
      (el.textContent ?? "").trim(),
    );
    expect(badgeTexts).toEqual(["草稿 v1"]);
    expect((card.textContent ?? "").split("草稿 v1")).toHaveLength(2);
    expect(card.textContent).toContain("尚未发布");
    const keyWarnings = errorSpy.mock.calls.filter((args) =>
      args.some((arg) => typeof arg === "string" && /same key|unique "key"|duplicate key/i.test(arg)),
    );
    expect(keyWarnings).toEqual([]);
  });

  it("K-02. 插入+重排+新增步骤：人门旧→新按稳定标识配对，新增步骤标准旧值为空且不错配", async () => {
    const { state, install } = createMockServer();
    install();
    render(<LivePartnersPage onOpenSheHome={noop} />);
    await openRevision();
    // Add X at the end, rename + new criteria, then move it to the top.
    fireEvent.click(screen.getByTestId("step-add"));
    fireEvent.change(screen.getByTestId("step-name-input"), { target: { value: "新增步骤X" } });
    fireEvent.change(screen.getByTestId("criteria-input"), { target: { value: "X新验收标准" } });
    fireEvent.click(screen.getByTestId("step-up-2"));
    fireEvent.click(screen.getByTestId("step-up-1"));
    // Also reorder an existing step (B ahead of A) so a real relative order change is detected.
    fireEvent.click(screen.getByTestId("step-up-2"));
    expect(screen.getAllByTestId(/^step-title-/).map((el) => el.textContent)).toEqual([
      "新增步骤X",
      "铺陈海雾底色与远景",
      "确定主光源与色温",
    ]);
    // Edit original step A's acceptance criteria (now at index 2).
    fireEvent.click(screen.getByTestId("step-select-2"));
    fireEvent.change(screen.getByTestId("criteria-input"), { target: { value: "A新验收标准" } });
    fireEvent.click(screen.getByTestId("main-tab-review"));
    expect(screen.getByTestId("preflight-state").textContent).toContain("验收标准变更 2 处");
    expect(screen.getByTestId("preflight-criteria-0").textContent).toContain("新增步骤「新增步骤X」完成标准");
    expect(screen.getByTestId("preflight-criteria-old-0").textContent).toBe("");
    expect(screen.getByTestId("preflight-criteria-new-0").textContent).toBe("X新验收标准");
    expect(screen.getByTestId("preflight-criteria-1").textContent).toContain("步骤「确定主光源与色温」完成标准");
    expect(screen.getByTestId("preflight-criteria-old-1").textContent).toBe("海雾明度差 ≤ 15%，暖色面积占比 ≤ 20%");
    expect(screen.getByTestId("preflight-criteria-new-1").textContent).toBe("A新验收标准");
    fireEvent.click(screen.getByTestId("submit-publish-btn"));
    await screen.findByTestId("publish-gate");
    expect(screen.getByTestId("criteria-old").textContent).toBe("");
    expect(screen.getByTestId("criteria-new").textContent).toBe("X新验收标准");
    expect(screen.getByTestId("criteria-old-extra-1").textContent).toBe("海雾明度差 ≤ 15%，暖色面积占比 ≤ 20%");
    expect(screen.getByTestId("criteria-new-extra-1").textContent).toBe("A新验收标准");
    fireEvent.click(screen.getByTestId("gate-edit-more"));

    fireEvent.click(screen.getByTestId("main-tab-tests"));
    fireEvent.click(screen.getByTestId("right-tab-diff"));
    const diff = screen.getByTestId("diff-list");
    expect(diff.textContent).toContain("新增步骤「新增步骤X」");
    expect(diff.textContent).toContain("步骤顺序调整");
    expect(diff.textContent).toContain("步骤「确定主光源与色温」完成标准（验收 criteria）修改");

    // Save: payload keeps the reordered steps and five fields only; selection stays on X.
    fireEvent.click(screen.getByTestId("save-draft-btn"));
    await waitFor(() => expect(screen.getByTestId("workshop-feedback").textContent).toContain("草稿已保存"));
    const creates = callsOf(state, "POST", "/functions/fn-design/revisions", true);
    const payload = creates[creates.length - 1]!.body as { steps: Array<Record<string, unknown>> };
    expect(payload.steps.map((step) => step.title)).toEqual(["新增步骤X", "铺陈海雾底色与远景", "确定主光源与色温"]);
    expect(payload.steps[0]).toMatchObject({ ordinal: 1, title: "新增步骤X", acceptance: "X新验收标准" });
    expect(payload.steps[2]).toMatchObject({ ordinal: 3, title: "确定主光源与色温", acceptance: "A新验收标准" });
    for (const step of payload.steps) {
      expect(Object.keys(step).sort()).toEqual(["acceptance", "evidenceRequired", "instruction", "ordinal", "title"]);
    }
    fireEvent.click(screen.getByTestId("main-tab-content"));
    fireEvent.click(screen.getByTestId("mid-tab-steps"));
    expect(screen.getByTestId("active-step-no").textContent).toBe("03");
    expect((screen.getByTestId("step-name-input") as HTMLInputElement).value).toBe("确定主光源与色温");

    // Pure diff helper: removed step's old standard is listed too.
    const snapshot = {
      version: 1,
      scorecard: [],
      examples: { golden: 0, negative: 0 },
      steps: [{ id: "oldA", name: "旧步骤A", type: "理解与提取" as const, prompt: "x", references: [], criteria: "旧标准A", evidenceRequired: true }],
      criteria: "",
      body: "",
      covers: [],
      doesNotCover: [],
      whyChange: "",
      prediction: "",
      tests: [],
    };
    const nextDraft: FunctionDraftState = {
      steps: [
        { id: "newB", name: "新步骤B", type: "理解与提取", prompt: "y", references: [], criteria: "新标准B", evidenceRequired: true },
      ],
      criteria: "",
      body: "",
      covers: [],
      doesNotCover: [],
      whyChange: "",
      prediction: "",
      tests: [],
    };
    const changes = computeCriteriaChanges(snapshot, nextDraft);
    expect(changes.find((c) => c.scope.includes("新增步骤「新步骤B」"))).toMatchObject({ oldValue: "", newValue: "新标准B" });
    expect(changes.find((c) => c.scope.includes("已删除步骤「旧步骤A」"))).toMatchObject({ oldValue: "旧标准A", newValue: "" });
  });

  it("K-03. AI 起草「合并」必须先选来源并透传 mergeSourceIds；缺失来源不调用后端", async () => {
    const { state, install } = createMockServer();
    install();
    render(<LivePartnersPage onOpenSheHome={noop} />);
    await openRevision();
    fireEvent.click(screen.getByTestId("ai-draft-btn"));
    await screen.findByTestId("draft-tools-dialog");
    fireEvent.click(screen.getByTestId("ai-kind-merge"));
    expect(screen.getByTestId("ai-merge-sources")).toBeTruthy();
    fireEvent.click(screen.getByTestId("ai-start-btn"));
    expect((await screen.findByTestId("ai-error")).textContent).toContain("请选择要合并的来源职能");
    expect(callsOf(state, "POST", "/functions/fn-design/draft-ai", true)).toHaveLength(0);

    fireEvent.click(screen.getByTestId("ai-merge-source-fn-eng"));
    fireEvent.click(screen.getByTestId("ai-start-btn"));
    const card = await screen.findByTestId("ai-proposal-card");
    await waitFor(() => expect(card.textContent).toContain("已完成"));
    const calls = callsOf(state, "POST", "/functions/fn-design/draft-ai", true);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body).toMatchObject({ proposalKind: "merge", mergeSourceIds: ["fn-eng"] });
    const proposed = [...state.details["fn-design"]!.revisions!]
      .sort((a, b) => b.revision - a.revision)
      .find((rev) => rev.status === "proposed")!;
    expect(proposed.contextJson).toMatchObject({
      proposalKind: "merge",
      mergeSourceIds: ["fn-eng"],
      mergeStrategy: "deep_copy",
    });
  });

  it("K-04. 同时存在旧 draft 与较新 proposed 时，「基于此新建草稿」使用当前展示的 proposed 内容", async () => {
    const { state, install } = createMockServer();
    const detail = state.details["fn-design"]!;
    const oldDraft = makeRevision({
      revisionId: "rev-design-4",
      functionId: "fn-design",
      revision: 4,
      status: "draft",
      body: "旧草稿正文_OLD",
      steps: [makeStep({ stepId: "old_draft_step", ordinal: 1, title: "旧草稿步骤_OLD", acceptance: "旧草稿标准", instruction: "旧指令" })],
      predictionJson: { summary: "旧草稿预期" },
    });
    const proposed = makeRevision({
      revisionId: "rev-design-5",
      functionId: "fn-design",
      revision: 5,
      status: "proposed",
      body: "审阅中的新提案正文_NEW",
      steps: [makeStep({ stepId: "new_prop_step", ordinal: 1, title: "审阅中的新提案步骤_NEW", acceptance: "新提案标准", instruction: "新指令" })],
      whyChange: "AI 或合并提案",
      predictionJson: { summary: "新提案预期" },
      contextJson: { proposalKind: "improve", covers: ["新覆盖"], doesNotCover: ["新不覆盖"] },
    });
    detail.revisions = [oldDraft, proposed, ...(detail.revisions ?? [])];
    install();
    render(<LivePartnersPage onOpenSheHome={noop} />);
    await openRevision();
    expect(screen.getByTestId("proposed-banner")).toBeTruthy();
    expect((screen.getByTestId("step-name-input") as HTMLInputElement).value).toBe("审阅中的新提案步骤_NEW");
    fireEvent.click(screen.getByTestId("proposed-new-draft-btn"));
    await waitFor(() => expect((screen.getByTestId("step-name-input") as HTMLInputElement).disabled).toBe(false));
    const newestDraft = [...state.details["fn-design"]!.revisions!]
      .filter((rev) => rev.status === "draft")
      .sort((a, b) => b.revision - a.revision)[0]!;
    expect(newestDraft.revision).toBe(6);
    expect(newestDraft.body).toBe("审阅中的新提案正文_NEW");
    expect(newestDraft.steps?.[0]?.title).toBe("审阅中的新提案步骤_NEW");
    expect(newestDraft.body).not.toContain("_OLD");
    expect((screen.getByTestId("step-name-input") as HTMLInputElement).value).toBe("审阅中的新提案步骤_NEW");
  });

  it("K-09. 长期设定未保存修改接入统一离开守卫；保存并离开等待真实保存成功后切换", async () => {
    const { state, install } = createMockServer();
    install();
    render(<LivePartnersPage onOpenSheHome={noop} />);
    await openDetail();
    fireEvent.click(screen.getByTestId("detail-tab-memory"));
    await waitFor(() =>
      expect((screen.getByTestId("principles-input") as HTMLTextAreaElement).value).toBe(
        "先读原话里的情绪与硬要求，再动笔排布光色。",
      ),
    );
    fireEvent.change(screen.getByTestId("principles-input"), { target: { value: "未保存的长期设定草稿" } });
    fireEvent.click(screen.getByTestId("lens-all"));
    const guard = await screen.findByTestId("leave-guard-dialog");
    expect(guard.textContent).toContain("切换到「全部伙伴」");
    expect(screen.getByTestId("leave-guard-save").textContent).toBe("保存设定并离开");
    fireEvent.click(screen.getByTestId("leave-guard-cancel"));
    expect((screen.getByTestId("principles-input") as HTMLTextAreaElement).value).toBe("未保存的长期设定草稿");
    expect(callsOf(state, "POST", "/w3/partner/bots/bot_designer/long-term/", false)).toHaveLength(0);

    fireEvent.click(screen.getByTestId("lens-all"));
    await screen.findByTestId("leave-guard-dialog");
    fireEvent.click(screen.getByTestId("leave-guard-save"));
    await screen.findByTestId("lens-all-view");
    const saves = callsOf(state, "POST", "/w3/partner/bots/bot_designer/long-term/mem_lt_1", true);
    expect(saves).toHaveLength(1);
    expect(saves[0]!.body).toMatchObject({ body: "未保存的长期设定草稿" });
    fireEvent.click(screen.getByTestId("partner-open-designer"));
    fireEvent.click(await screen.findByTestId("detail-tab-memory"));
    await waitFor(() => {
      expect((screen.getByTestId("principles-input") as HTMLTextAreaElement).value).toBe("未保存的长期设定草稿");
    });
  });

  it("K-10. 切换任意记忆「对 AI 隐藏」刷新列表时不覆盖左栏未保存的长期设定", async () => {
    const { state, install } = createMockServer();
    install();
    render(<LivePartnersPage onOpenSheHome={noop} />);
    await openDetail();
    fireEvent.click(screen.getByTestId("detail-tab-memory"));
    await waitFor(() =>
      expect((screen.getByTestId("principles-input") as HTMLTextAreaElement).value).toBe(
        "先读原话里的情绪与硬要求，再动笔排布光色。",
      ),
    );
    fireEvent.change(screen.getByTestId("principles-input"), { target: { value: "正在写第 2 条长期设定，别覆盖我" } });
    fireEvent.click(document.getElementById("mem-switch-mem_shared_1")!);
    await waitFor(() => expect(screen.getByTestId("memory-item-mem_shared_1").textContent).toContain("对 AI 隐藏"));
    expect((screen.getByTestId("principles-input") as HTMLTextAreaElement).value).toBe("正在写第 2 条长期设定，别覆盖我");
    expect((screen.getByTestId("save-principles-btn") as HTMLButtonElement).disabled).toBe(false);
    expect(callsOf(state, "PATCH", "/memories/mem_shared_1/visibility", true)).toHaveLength(1);
  });

  it("K-11 / K-17 / K-18. 历史版本 chip 查看对应内容；签署计数与正文兜底文案真实；只读移动禁用且保存后选中不跳", async () => {
    const { state, install } = createMockServer();
    install();
    render(<LivePartnersPage onOpenSheHome={noop} />);
    await openRevision();
    fireEvent.click(screen.getByTestId("mid-tab-reasons"));
    const history = screen.getByTestId("revision-history");
    expect(history.textContent).toContain("v2 历史线上版");
    fireEvent.click(within(history).getByTestId("revision-history-rev-rev-design-2"));
    expect((await screen.findByTestId("history-view-banner")).textContent).toContain("正在查看历史版本 v2（只读对照）");
    fireEvent.click(screen.getByTestId("mid-tab-body"));
    expect((screen.getByTestId("body-input") as HTMLTextAreaElement).value).toBe("更旧正文：只用冷灰铺底。");
    expect((screen.getByTestId("body-input") as HTMLTextAreaElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId("history-back-to-draft-btn"));
    expect(screen.queryByTestId("history-view-banner")).toBeNull();
    expect((screen.getByTestId("body-input") as HTMLTextAreaElement).disabled).toBe(false);
    expect((screen.getByTestId("body-input") as HTMLTextAreaElement).value).toBe("旧正文：保持海雾明度差，暖色只作点睛。");

    // Evidence panel signoff count matches real rows (revisions.length * 2 = 6).
    fireEvent.click(screen.getByTestId("main-tab-tests"));
    fireEvent.click(screen.getByTestId("open-evidence-btn"));
    const signoffTab = await screen.findByRole("tab", { name: /签署留痕/ });
    expect(signoffTab.textContent).toContain("6");

    // Empty body warning matches the fallback behavior (publish remains possible).
    fireEvent.click(screen.getByTestId("main-tab-content"));
    fireEvent.click(screen.getByTestId("mid-tab-body"));
    fireEvent.change(screen.getByTestId("body-input"), { target: { value: "" } });
    fireEvent.click(screen.getByTestId("main-tab-review"));
    expect(screen.getByTestId("preflight-hints").textContent).toContain("保存与发布时会用线上正文兜底");
    expect((screen.getByTestId("submit-publish-btn") as HTMLButtonElement).disabled).toBe(false);

    // Selection survives save for a newly added step.
    fireEvent.click(screen.getByTestId("main-tab-content"));
    fireEvent.click(screen.getByTestId("mid-tab-steps"));
    fireEvent.click(screen.getByTestId("step-add"));
    expect(screen.getByTestId("active-step-no").textContent).toBe("03");
    fireEvent.click(screen.getByTestId("save-draft-btn"));
    await waitFor(() => expect(screen.getByTestId("workshop-feedback").textContent).toContain("草稿已保存"));
    expect(screen.getByTestId("active-step-no").textContent).toBe("03");
    expect((screen.getByTestId("step-name-input") as HTMLInputElement).value).toBe("新步骤 · 待命名");
    expect(state.details["fn-design"]).toBeTruthy();
  });

  it("K-18. 审阅中只读态步骤上移/下移按钮禁用；样本数减少不算退化（mapScorecard）", async () => {
    const { state, install } = createMockServer();
    const detail = state.details["fn-design"]!;
    const proposed = makeRevision({
      revisionId: "rev-design-4",
      functionId: "fn-design",
      revision: 4,
      status: "proposed",
      body: "审阅中提案",
      steps: [
        makeStep({ stepId: "p1", ordinal: 1, title: "提案步骤一" }),
        makeStep({ stepId: "p2", ordinal: 2, title: "提案步骤二" }),
      ],
    });
    detail.revisions = [proposed, ...(detail.revisions ?? [])];
    install();
    render(<LivePartnersPage onOpenSheHome={noop} />);
    await openRevision();
    expect((screen.getByTestId("step-up-0") as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId("step-down-0") as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId("step-up-1") as HTMLButtonElement).disabled).toBe(true);

    // Fewer samples but higher success rate is NOT a regression and shows no sample row.
    const live = makeRevision({
      revisionId: "live",
      revision: 1,
      status: "published",
      body: "x",
      steps: [],
      utilityJson: { samples: 8, successRate: 0.7, score: 0.7 },
    });
    const cand = makeRevision({
      revisionId: "cand",
      revision: 2,
      status: "draft",
      body: "x",
      steps: [],
      utilityJson: { samples: 3, successRate: 0.9, score: 0.9 },
    });
    const rows = mapScorecard(live, cand);
    expect(rows.some((row) => row.label === "登记样本数")).toBe(false);
    expect(rows.every((row) => row.trend === "up")).toBe(true);
  });

  it("K-12 / K-13. 旗舰 botId 深链正确落到详情；现场岗位只读签来自真实 roster 并可跳花名册", async () => {
    const { state, install } = createMockServer();
    install();
    const onOpenProjectField = vi.fn();
    const handled = vi.fn();
    render(
      <LivePartnersPage
        onOpenSheHome={noop}
        onOpenProjectField={onOpenProjectField}
        navTarget={{ botId: "bot_flagship", tab: "functions", seq: 1 }}
        onNavTargetHandled={handled}
      />,
    );
    await screen.findByTestId("lens-detail-view");
    expect(screen.queryByTestId("nav-notice")).toBeNull();
    const detail = screen.getByTestId("lens-detail-view");
    expect(detail.textContent).toContain("超级肥鱼");
    expect(await screen.findByTestId("fn-card-fn-super")).toBeTruthy();
    expect(handled).toHaveBeenCalledWith(1);
    cleanup();

    render(<LivePartnersPage onOpenSheHome={noop} onOpenProjectField={onOpenProjectField} />);
    await openDetail();
    const positions = await screen.findByTestId("partner-positions");
    expect(positions.textContent).toContain("在〈海光诗集〉担任负责人");
    expect(positions.textContent).not.toContain("工作线");
    fireEvent.click(screen.getByTestId("go-field-roster-btn"));
    expect(onOpenProjectField).toHaveBeenCalledWith("proj-1", "settings");
    expect(state.calls.some((call) => call.method === "GET" && call.path === "/projects")).toBe(true);
    expect(state.calls.some((call) => call.method === "GET" && call.path === "/projects/proj-1/roster")).toBe(true);
  });

  it("K-14. 任务掉出最近 40 条时保持轮询（不误报失败）并能等到完成；刷新未找到新修订时不假报成功", async () => {
    const { state, install } = createMockServer();
    state.aiTaskStatus = "queued";
    install();
    const first = render(<LivePartnersPage onOpenSheHome={noop} />);
    await openRevision();
    fireEvent.click(screen.getByTestId("ai-draft-btn"));
    await screen.findByTestId("draft-tools-dialog");
    fireEvent.change(screen.getByTestId("ai-why-input"), { target: { value: "补一条约束" } });
    fireEvent.click(screen.getByTestId("ai-start-btn"));
    const card = await screen.findByTestId("ai-proposal-card");
    expect(card.textContent).toContain("排队中");
    const pendingTask = state.tasks[0]!;
    state.tasks = [];
    await waitFor(() => expect(card.textContent).toContain("继续查询中"), { timeout: 3500 });
    expect(card.textContent).not.toContain("失败");
    expect(card.textContent).not.toContain("已停放");
    pendingTask.status = "done";
    state.tasks = [pendingTask];
    await waitFor(() => expect(card.textContent).toContain("已完成"), { timeout: 4500 });
    fireEvent.click(screen.getByTestId("ai-adopt-btn"));
    await waitFor(() => expect(screen.queryByTestId("draft-tools-dialog")).toBeNull());
    await waitFor(() => expect(screen.getByTestId("workshop-feedback").textContent).toContain("已刷新职能详情"));
    first.unmount();

    // Negative: task done but no new proposed revision -> honest error, no fake success.
    cleanup();
    const second = createMockServer();
    second.state.aiSkipRevision = true;
    second.state.aiTaskStatus = "done";
    second.install();
    render(<LivePartnersPage onOpenSheHome={noop} />);
    await openRevision();
    fireEvent.click(screen.getByTestId("ai-draft-btn"));
    await screen.findByTestId("draft-tools-dialog");
    fireEvent.change(screen.getByTestId("ai-why-input"), { target: { value: "补一条约束" } });
    fireEvent.click(screen.getByTestId("ai-start-btn"));
    const card2 = await screen.findByTestId("ai-proposal-card");
    await waitFor(() => expect(card2.textContent).toContain("已完成"));
    fireEvent.click(screen.getByTestId("ai-adopt-btn"));
    const error = await screen.findByTestId("ai-error");
    expect(error.textContent).toContain("未在最新职能详情中找到对应的审阅中修订");
    expect(screen.getByTestId("draft-tools-dialog")).toBeTruthy();
    expect(screen.queryByTestId("workshop-feedback")).toBeNull();
  }, 30000);

  it("K-19. 回滚确认文案不再承诺重置草稿；脏草稿回滚先走单层离开守卫", async () => {
    const { state, install } = createMockServer();
    attachDraftToDesign(state);
    install();
    render(<LivePartnersPage onOpenSheHome={noop} />);
    await openRevision();
    fireEvent.change(screen.getByTestId("step-name-input"), { target: { value: "回滚前未保存的本地修改" } });
    fireEvent.click(screen.getByTestId("main-tab-tests"));
    const rollback = within(screen.getByTestId("version-history")).getByTestId("rollback-btn");
    fireEvent.click(rollback);
    const strip = screen.getByTestId("rollback-strip");
    expect(strip.textContent).toContain("只切换线上生效版本");
    expect(strip.textContent).not.toContain("当前草稿将同步重置为该版本快照");
    expect(strip.textContent).toContain("当前有未保存的编辑");
    fireEvent.click(screen.getByTestId("rollback-confirm"));
    await screen.findByTestId("leave-guard-dialog");
    fireEvent.click(screen.getByTestId("leave-guard-cancel"));
    expect(callsOf(state, "POST", "/functions/fn-design/rollback", true)).toHaveLength(0);
    fireEvent.click(screen.getByTestId("rollback-confirm"));
    await screen.findByTestId("leave-guard-dialog");
    fireEvent.click(screen.getByTestId("leave-guard-discard"));
    await waitFor(() => expect(screen.getByTestId("workshop-feedback").textContent).toContain("已回滚线上到 v2"));
    expect(callsOf(state, "POST", "/functions/fn-design/rollback", true)).toHaveLength(1);
    expect(state.details["fn-design"]!.currentRevisionId).toBe("rev-design-2");
  });

  it("K-20. 权限范围中文化、过期/吊销状态与自定义伙伴默认头像不戴皇冠", async () => {
    expect(scopeLabel("repo")).toBe("代码仓库范围");
    expect(scopeLabel("worktree")).toBe("隔离工作副本范围");
    expect(scopeLabel("doc")).toBe("文档范围");
    expect(scopeLabel("session")).toBe("会话范围");
    expect(scopeLabel("channel")).toBe("消息渠道范围");
    expect(scopeLabel("host")).toBe("主机范围");
    const rows = mapPoliciesForBot(
      [
        {
          policyId: "expired",
          subjectKind: "bot",
          subjectId: "bot_designer",
          capability: "doc.read",
          scopeKind: "doc",
          effect: "allow",
          expiresAt: "2020-01-01T00:00:00Z",
        },
        {
          policyId: "revoked",
          subjectKind: "bot",
          subjectId: "bot_designer",
          capability: "host.exec",
          scopeKind: "repo",
          effect: "allow",
          revokedAt: "2026-12-01T00:00:00Z",
        },
      ],
      "bot_designer",
    );
    expect(rows[0]!.expired).toBe(true);
    expect(rows[1]!.revoked).toBe(true);

    const { state, install } = createMockServer();
    state.policies.push(
      {
        policyId: "pol_expired",
        subjectKind: "bot",
        subjectId: "bot_designer",
        capability: "doc.read",
        scopeKind: "doc",
        effect: "allow",
        expiresAt: "2020-01-01T00:00:00Z",
      },
      {
        policyId: "pol_revoked",
        subjectKind: "bot",
        subjectId: "bot_designer",
        capability: "host.exec",
        scopeKind: "repo",
        effect: "allow",
        revokedAt: "2026-12-01T00:00:00Z",
      },
    );
    install();
    render(<LivePartnersPage onOpenSheHome={noop} />);
    await openDetail();
    fireEvent.click(screen.getByTestId("detail-tab-perm"));
    await screen.findByText("library.read");
    const perm = screen.getByTestId("detail-lens-perm");
    expect(perm.textContent).toContain("文档范围");
    expect(perm.textContent).toContain("已过期");
    expect(perm.textContent).toContain("代码仓库范围");
    expect(perm.textContent).toContain("已吊销");
    expect(perm.querySelectorAll('.sfp-perm-row[data-state="inactive"]').length).toBeGreaterThanOrEqual(2);
    expect(perm.querySelectorAll('.sfp-perm-status[data-state="inactive"]').length).toBeGreaterThanOrEqual(2);

    const custom = {
      id: "bot_custom",
      botId: "bot_custom",
      name: "自定义伙伴",
      craft: "x",
      tagline: "x",
      intro: "x",
      focusLine: "",
      seal: "compass",
      art: { file: "x.webp", position: "50% 50%", zoom: 1, alt: "" },
      defaultRole: "worker",
      principles: [],
      memory: { habit: [], preference: [], lesson: [] },
      permissions: [],
    } satisfies PartnerDef;
    expect(effectiveAvatarFor(custom, null)).toBeNull();
  });

  it("K-05. 未保存守卫：切镜头取消不丢草稿；导入职能草稿文本提升到父级不因切镜头丢失", async () => {
    const { install } = createMockServer();
    install();
    render(<LivePartnersPage onOpenSheHome={noop} />);
    await openDetail();
    fireEvent.click(screen.getByTestId("import-function-btn"));
    await screen.findByTestId("import-panel");
    fireEvent.change(screen.getByTestId("import-raw-input"), { target: { value: "# 还没提交的导入草稿" } });
    fireEvent.click(screen.getByTestId("lens-all"));
    await screen.findByTestId("lens-all-view");
    expect(screen.queryByTestId("leave-guard-dialog")).toBeNull();
    fireEvent.click(screen.getByTestId("partner-open-designer"));
    await screen.findByTestId("lens-detail-view");
    fireEvent.click(screen.getByTestId("import-function-btn"));
    await screen.findByTestId("import-panel");
    expect((screen.getByTestId("import-raw-input") as HTMLTextAreaElement).value).toBe("# 还没提交的导入草稿");
  });
});
