// @vitest-environment jsdom
/**
 * S4 R2 regressions — backend stepId rebuild diff pairing, publish/rollback
 * baseline sync, real mergedFrom → mergeSourceIds submit bridge and draft
 * switch isolation (no stale unsaved edit leaking into a new draft).
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  LivePartnersPage,
  cloneDraftState,
  computeCriteriaChanges,
  computeDraftDiff,
  draftFromFunction,
  reconcileDraftBaselineStore,
  type FunctionDraftState,
  type FunctionSnapshot,
  type FunctionStep,
} from "../src/client/components/partners/index.ts";
import { clearSuperfishCache } from "../src/client/cache.ts";
import {
  attachDraftToDesign,
  callsOf,
  createMockServer,
  makeRevision,
  makeStep,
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

function snapshotWith(steps: FunctionSnapshot["steps"]): FunctionSnapshot {
  return {
    version: 3,
    scorecard: [],
    examples: { golden: 0, negative: 0 },
    steps,
    criteria: "总体验收标准",
    body: "正文",
    covers: [],
    doesNotCover: [],
    whyChange: "",
    prediction: "",
    tests: [],
  };
}
function draftWith(steps: FunctionDraftState["steps"]): FunctionDraftState {
  return {
    steps,
    criteria: "总体验收标准",
    body: "正文",
    covers: [],
    doesNotCover: [],
    whyChange: "",
    prediction: "",
    tests: [],
  };
}

function rawStep(
  overrides: Partial<FunctionStep> & { readonly id: string; readonly name: string },
): FunctionStep {
  return {
    type: "理解与提取",
    prompt: "",
    references: [],
    criteria: "",
    evidenceRequired: false,
    ...overrides,
  };
}

async function openDesignerRevision(): Promise<void> {
  fireEvent.click(await screen.findByTestId("partner-rev-designer"));
  await screen.findByTestId("revision-workshop");
}

describe("S4 R2 regressions — rebuilt stepIds, merge bridge, draft isolation", () => {
  it("R2-H-01a 后端重建 stepId（内容未变/仅重排/仅改标准）不报假增删；裸 id 硬配必失败", () => {
    const stepA = rawStep({
      id: "srv-a",
      name: "读懂原话",
      prompt: "摘录委托里的情绪与画面关键词",
      criteria: "关键词覆盖 100%",
      evidenceRequired: false,
    });
    const stepB = rawStep({
      id: "srv-b",
      name: "确定主光",
      prompt: "确定主光源方向与色温",
      criteria: "暖色面积 ≤ 12%",
      evidenceRequired: true,
    });
    const base = snapshotWith([stepA, stepB]);
    // Backend PATCH rebuilt both ids but content is identical.
    const rebuiltSame = draftWith([
      { ...stepA, id: "patch-a" },
      { ...stepB, id: "patch-b" },
    ]);
    expect(computeDraftDiff(base, rebuiltSame)).toEqual([]);
    expect(computeCriteriaChanges(base, rebuiltSame)).toEqual([]);
    // A naive raw-id pairing would turn the same content into all-added/all-removed.
    const naiveBaseIds = new Set(base.steps.map((step) => step.id));
    const naiveUnmatched = rebuiltSame.steps.filter((step) => !naiveBaseIds.has(step.id));
    expect(naiveUnmatched).toHaveLength(2);

    // Only reordered + rebuilt ids: only an order change, no add/remove.
    const rebuiltReordered = draftWith([
      { ...stepB, id: "patch-b" },
      { ...stepA, id: "patch-a" },
    ]);
    const reorderItems = computeDraftDiff(base, rebuiltReordered);
    expect(reorderItems.map((item) => item.kind)).toEqual(["step-order"]);
    expect(computeCriteriaChanges(base, rebuiltReordered)).toEqual([]);

    // Criteria edited on a rebuilt step: paired as a modification with the old value, not empty→new.
    const rebuiltEdited = draftWith([
      { ...stepA, id: "patch-a" },
      { ...stepB, id: "patch-b", criteria: "暖色面积 ≤ 10%" },
    ]);
    const editedItems = computeDraftDiff(base, rebuiltEdited);
    expect(editedItems.filter((item) => item.kind === "step-added" || item.kind === "step-removed")).toHaveLength(0);
    expect(editedItems.find((item) => item.kind === "step-criteria")?.detail).toContain(
      "旧标准：暖色面积 ≤ 12% → 新标准：暖色面积 ≤ 10%",
    );
    const criteria = computeCriteriaChanges(base, rebuiltEdited);
    expect(criteria).toHaveLength(1);
    expect(criteria[0]).toMatchObject({
      id: "step-criteria-patch-b",
      stepId: "patch-b",
      oldValue: "暖色面积 ≤ 12%",
      newValue: "暖色面积 ≤ 10%",
    });
  });

  it("R2-H-01b 编辑草稿→发布（后端 PATCH 重建 stepId）后 diff 为 0、无 criteria 变更，选中步骤按内容保持", async () => {
    const { state, install } = createMockServer();
    attachDraftToDesign(state);
    install();
    render(<LivePartnersPage onOpenSheHome={noop} />);
    await openDesignerRevision();
    fireEvent.click(screen.getByTestId("step-select-1"));
    fireEvent.change(screen.getByTestId("step-prompt-input"), {
      target: { value: "发布前更新的第二步骤提示词" },
    });
    expect(screen.getByTestId("active-step-no").textContent).toBe("02");
    fireEvent.click(screen.getByTestId("submit-publish-btn"));
    await screen.findByTestId("publish-gate");
    fireEvent.click(screen.getByTestId("gate-approve"));
    await waitFor(() => expect(screen.getByTestId("workshop-feedback").textContent).toContain("已发布 v"));
    await waitFor(() => expect(screen.queryByTestId("publish-gate")).toBeNull());
    const detail = state.details["fn-design"]!;
    const published = detail.revisions!.find((rev) => rev.revisionId === detail.currentRevisionId)!;
    expect(published.status).toBe("published");
    // Proof the backend PATCH rebuilt every step id after our edit.
    expect(published.steps!.map((step) => step.stepId).every((id) => id.includes("_patched_"))).toBe(true);
    // The selected step follows its content across the id rebuild.
    await waitFor(() => expect(screen.getByTestId("active-step-no").textContent).toBe("02"));
    expect((screen.getByTestId("step-prompt-input") as HTMLTextAreaElement).value).toBe("发布前更新的第二步骤提示词");

    fireEvent.click(screen.getByTestId("main-tab-tests"));
    fireEvent.click(screen.getByTestId("right-tab-diff"));
    expect(screen.getByTestId("diff-empty")).toBeTruthy();
    expect(screen.queryByText(/新增步骤「/)).toBeNull();
    expect(screen.queryByText(/删除步骤「/)).toBeNull();
    fireEvent.click(screen.getByTestId("main-tab-review"));
    expect(screen.getByTestId("preflight-state").textContent).toBe("验收标准与基线一致");
  });

  it("R2-H-01c 回滚到 v2 后基线一致报 0 差异；只改一处标准时人门只报那 1 处且旧值非空", async () => {
    const { state, install } = createMockServer();
    install();
    render(<LivePartnersPage onOpenSheHome={noop} />);
    await openDesignerRevision();
    fireEvent.click(screen.getByTestId("main-tab-tests"));
    const rollback = await screen.findByTestId("rollback-btn");
    fireEvent.click(rollback);
    expect((await screen.findByTestId("rollback-strip")).textContent).toContain("回滚");
    fireEvent.click(screen.getByTestId("rollback-confirm"));
    await waitFor(() => expect(screen.getByTestId("workshop-feedback").textContent).toContain("已回滚线上到 v2"));
    expect(state.details["fn-design"]!.currentRevisionId).toBe("rev-design-2");

    fireEvent.click(screen.getByTestId("right-tab-diff"));
    expect(screen.getByTestId("diff-empty")).toBeTruthy();
    fireEvent.click(screen.getByTestId("main-tab-review"));
    expect(screen.getByTestId("preflight-state").textContent).toBe("验收标准与基线一致");

    // Now make one real change to the second v2 step's acceptance criteria.
    fireEvent.click(screen.getByTestId("main-tab-content"));
    fireEvent.click(screen.getByTestId("mid-tab-steps"));
    fireEvent.click(screen.getByTestId("step-select-1"));
    fireEvent.change(screen.getByTestId("criteria-input"), {
      target: { value: "回滚后新改的第二步标准" },
    });
    fireEvent.click(screen.getByTestId("main-tab-review"));
    expect(screen.getByTestId("preflight-state").textContent).toContain("验收标准变更 1 处");
    expect(screen.queryByText(/新增步骤「/)).toBeNull();
    expect(screen.queryByText(/已删除步骤「/)).toBeNull();
    expect(screen.getByTestId("preflight-criteria-old-0").textContent).toBe("远景与海雾交界没有脏灰");
    expect(screen.getByTestId("preflight-criteria-new-0").textContent).toBe("回滚后新改的第二步标准");
  });

  it("R2-M-02a 真实 /functions/merge 写 mergedFrom；基于其新建草稿携带 mergeSourceIds+deep_copy 并可提交审阅", async () => {
    const { state, install } = createMockServer();
    install();
    render(<LivePartnersPage onOpenSheHome={noop} />);
    await openDesignerRevision();
    fireEvent.click(screen.getByTestId("merge-fn-btn"));
    await screen.findByTestId("draft-tools-dialog");
    fireEvent.click(screen.getByTestId("draft-tab-merge"));
    fireEvent.click(screen.getByTestId("merge-candidate-fn-eng"));
    fireEvent.change(screen.getByTestId("merge-why-input"), { target: { value: "收敛重叠的检查步骤" } });
    fireEvent.click(screen.getByTestId("merge-confirm-btn"));
    await waitFor(() => expect(screen.queryByTestId("draft-tools-dialog")).toBeNull());
    await screen.findByTestId("proposed-banner");
    const mergedProposal = [...state.details["fn-design"]!.revisions!]
      .sort((a, b) => b.revision - a.revision)
      .find((rev) => rev.status === "proposed")!;
    expect(mergedProposal.contextJson).toMatchObject({
      proposalKind: "merge",
      mergeStrategy: "deep_copy",
      mergedFrom: ["fn-eng"],
    });
    expect("mergeSourceIds" in (mergedProposal.contextJson ?? {})).toBe(false);

    fireEvent.click(screen.getByTestId("proposed-new-draft-btn"));
    await waitFor(() => expect((screen.getByTestId("step-name-input") as HTMLInputElement).disabled).toBe(false));
    const createdDraft = [...state.details["fn-design"]!.revisions!]
      .sort((a, b) => b.revision - a.revision)
      .find((rev) => rev.status === "draft")!;
    expect(createdDraft.revision).toBeGreaterThan(mergedProposal.revision);
    expect(createdDraft.contextJson).toMatchObject({
      proposalKind: "merge",
      mergeStrategy: "deep_copy",
      mergeSourceIds: ["fn-eng"],
    });
    fireEvent.click(screen.getByTestId("submit-review-btn"));
    await waitFor(() =>
      expect(screen.getByTestId("workshop-feedback").textContent).toContain("已提交审阅"),
    );
    expect(screen.queryByTestId("workshop-error")).toBeNull();
    const submitted = state.details["fn-design"]!.revisions!.find((rev) => rev.revisionId === createdDraft.revisionId)!;
    expect(submitted.status).toBe("proposed");
    expect(submitted.contextJson).toMatchObject({ mergeSourceIds: ["fn-eng"], mergeStrategy: "deep_copy" });
    expect(callsOf(state, "POST", `/functions/revisions/${createdDraft.revisionId}/submit`, true)).toHaveLength(1);
  });

  it("R2-M-02b 合并提案缺来源时提交审阅由后端 MERGE_STRATEGY_REQUIRED 拦截并如实显示错误", async () => {
    const { state, install } = createMockServer();
    const badMerge = makeRevision({
      revisionId: "rev-design-9",
      functionId: "fn-design",
      revision: 9,
      status: "proposed",
      body: "缺来源的合并提案正文",
      steps: [makeStep({ stepId: "bad-1", ordinal: 1, title: "合并步骤", instruction: "照做" })],
      predictionJson: { summary: "合并预期" },
      contextJson: { proposalKind: "merge", mergeStrategy: "deep_copy", mergedFrom: [], covers: [], doesNotCover: [] },
    });
    state.details["fn-design"]!.revisions = [badMerge, ...(state.details["fn-design"]!.revisions ?? [])];
    install();
    render(<LivePartnersPage onOpenSheHome={noop} />);
    await openDesignerRevision();
    await screen.findByTestId("proposed-banner");
    fireEvent.click(screen.getByTestId("proposed-new-draft-btn"));
    await waitFor(() => expect((screen.getByTestId("step-name-input") as HTMLInputElement).disabled).toBe(false));
    const draft = [...state.details["fn-design"]!.revisions!]
      .sort((a, b) => b.revision - a.revision)
      .find((rev) => rev.status === "draft")!;
    expect(draft.contextJson).toMatchObject({ proposalKind: "merge" });
    expect(draft.contextJson?.mergeSourceIds ?? null).toBeNull();
    fireEvent.click(screen.getByTestId("submit-review-btn"));
    const error = await screen.findByTestId("workshop-error");
    expect(error.textContent).toContain("MERGE_STRATEGY_REQUIRED");
    expect(error.textContent).toContain("mergeSourceIds");
    expect(state.details["fn-design"]!.revisions!.find((rev) => rev.revisionId === draft.revisionId)!.status).toBe("draft");
  });

  it("R2-L-03a 同草稿首帧只补 saved 基线不吞编辑；切到不同服务端草稿时正确重置不串旧编辑", async () => {
    const { state, install } = createMockServer();
    attachDraftToDesign(state);
    install();
    // Pure store branch: user edit arrived before the initialization effect.
    const serverFn = { ...makeFn("fn-a") };
    const base = draftFromFunction(serverFn);
    const edited: FunctionDraftState = {
      ...cloneDraftState(base),
      steps: base.steps.map((step, index) => (index === 0 ? { ...step, prompt: "首帧即时编辑" } : step)),
    };
    const race = reconcileDraftBaselineStore({ drafts: { "fn-a": edited }, saved: {} }, [serverFn]);
    expect(race.drafts["fn-a"]!.steps[0]!.prompt).toBe("首帧即时编辑");
    expect(race.saved["fn-a"]!.steps[0]!.prompt).toBe(base.steps[0]!.prompt);
    // Clean old buffer switches to a new server draft (new content + new ids).
    const newFn = {
      ...serverFn,
      body: "新草稿正文",
      steps: [{ ...base.steps[0]!, id: "new-srv-id", prompt: "新草稿提示词" }],
    };
    const switched = reconcileDraftBaselineStore(
      { drafts: { "fn-a": cloneDraftState(base) }, saved: { "fn-a": cloneDraftState(base) } },
      [newFn],
    );
    expect(switched.drafts["fn-a"]!.body).toBe("新草稿正文");
    expect(switched.drafts["fn-a"]!.steps[0]).toMatchObject({ id: "new-srv-id", prompt: "新草稿提示词" });
    expect(switched.saved["fn-a"]!.steps[0]).toMatchObject({ id: "new-srv-id", prompt: "新草稿提示词" });

    // UI: an unsaved edit on draft v4 must not leak into the new draft v5
    // created through「新建修订」→「放弃修改并离开」.
    render(<LivePartnersPage onOpenSheHome={noop} />);
    await openDesignerRevision();
    const prompt = screen.getByTestId("step-prompt-input") as HTMLTextAreaElement;
    const originalPrompt = prompt.value;
    fireEvent.change(prompt, { target: { value: "上一草稿未保存的话" } });
    expect((screen.getByTestId("revision-workshop").getAttribute("data-dirty"))).toBe("true");
    fireEvent.click(screen.getByTestId("new-revision-btn"));
    await screen.findByTestId("leave-guard-dialog");
    fireEvent.click(screen.getByTestId("leave-guard-discard"));
    await waitFor(() =>
      expect(callsOf(state, "POST", "/functions/fn-design/revisions", true)).toHaveLength(1),
    );
    await waitFor(() =>
      expect((screen.getByTestId("step-prompt-input") as HTMLTextAreaElement).value).toBe(originalPrompt),
    );
    expect((screen.getByTestId("step-prompt-input") as HTMLTextAreaElement).value).not.toContain("上一草稿未保存的话");
    expect(callsOf(state, "POST", "/functions/fn-design/revisions", true)[0]!.body).toMatchObject({
      steps: expect.arrayContaining([expect.objectContaining({ instruction: originalPrompt })]),
    });
  });
});

function makeFn(id: string) {
  return {
    id,
    partnerId: "designer",
    name: "职能A",
    status: "published" as const,
    publishedVersion: 1,
    draftVersion: 2,
    examples: { golden: 0, negative: 0 },
    scorecard: [],
    steps: [
      rawStep({ id: "s1", name: "第一步", prompt: "初始提示词", criteria: "标准一" }),
    ],
    criteria: "总体标准",
    tests: [],
    diffs: [],
    body: "旧正文",
    covers: [],
    doesNotCover: [],
    whyChange: "",
    prediction: "",
    publishedSnapshot: null,
    sourceMemory: null,
  };
}
