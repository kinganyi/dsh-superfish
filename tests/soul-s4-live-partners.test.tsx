// @vitest-environment jsdom
/**
 * S4 live partners — real interfaces, real persistence, real human gate.
 * Every test renders the exported LivePartnersPage against a fetch mock shaped
 * exactly like the /superfish/api envelopes in api-partners-functions.json.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LivePartnersPage } from "../src/client/components/partners/index.ts";
import {
  PREDICTION_FALLBACK,
  buildPredictionJson,
  mapFunctionDetail,
  readPredictionFields,
  stepsToBackend,
} from "../src/client/components/partners/livePartnersMapper.ts";
import { INITIAL_FUNCTIONS } from "../src/client/components/partners/model.ts";
import { readAvatar, saveAvatar } from "../src/client/pages/bots/avatar.ts";
import { clearSuperfishCache } from "../src/client/cache.ts";
import {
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

function installDraftOnDesign(state: MockState, title = "草稿改写的主光源步骤"): void {
  const detail = state.details["fn-design"]!;
  const live = detail.revisions!.find((rev) => rev.revisionId === "rev-design-3")!;
  const draft = makeRevision({
    revisionId: "rev-design-4",
    functionId: "fn-design",
    revision: 4,
    status: "draft",
    body: "草稿正文：保留海雾底色，暖色只留给灯塔。",
    steps: [
      makeStep({
        stepId: "step_draft_1",
        ordinal: 1,
        title,
        instruction: "草稿指令：先确认主光源方向，再落色温。",
        acceptance: "新步骤标准：暖色面积 ≤ 12%",
        evidenceRequired: true,
      }),
      makeStep({
        stepId: "step_draft_2",
        ordinal: 2,
        title: "铺陈海雾底色与远景（草稿）",
        instruction: "草稿指令：先铺冷调海雾底色。",
        acceptance: "新远景标准：交界无脏灰",
        evidenceRequired: false,
      }),
    ],
    whyChange: "草稿理由：收紧暖色面积",
    predictionJson: { summary: "草稿预期：暖色面积稳定在 12% 以内", criteriaSummary: "草稿总体标准：暖色面积 ≤ 12%" },
    contextJson: { covers: ["封面与封底"], doesNotCover: ["跳过签字直接发布"] },
  });
  detail.revisions = [draft, ...(detail.revisions ?? [])];
  void live;
}

async function openDesignerRevision(): Promise<void> {
  const card = await screen.findByTestId("partner-rev-designer");
  fireEvent.click(card);
  await screen.findByTestId("revision-workshop");
}

async function openDesignerDetail(): Promise<void> {
  const card = await screen.findByTestId("partner-open-designer");
  fireEvent.click(card);
  await screen.findByTestId("lens-detail-view");
}

beforeEach(() => {
  localStorage.clear();
  clearSuperfishCache();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.stubGlobal("localStorage", new MemStorage());
});

describe("S4 live partners — real interfaces", () => {
  it("01. 只渲染接口返回的 active 真实伙伴：retired 不显示、无沙箱假名、无假职能名", async () => {
    const { install } = createMockServer();
    install();
    render(<LivePartnersPage onOpenSheHome={noop} />);
    await screen.findByTestId("partner-card-wrap-designer");
    expect(screen.getByText("体验设计师")).toBeTruthy();
    expect(screen.getByText("测试专用工程师乙")).toBeTruthy();
    expect(screen.queryByText("退休老伙伴")).toBeNull();
    // Real fixture names come from the API; sandbox fixture names never show.
    expect(screen.queryByText("软件工程师")).toBeNull();
    expect(screen.queryByText("质量工程师")).toBeNull();
    expect(screen.getByTestId("partners-count").textContent).toContain("3 位伙伴");
    const designerMeta = screen.getByTestId("partner-card-wrap-designer").textContent ?? "";
    expect(designerMeta).toContain("已发布 1 项职能");
    const flagship = screen.getByTestId("flagship-function");
    expect(flagship.textContent).toContain("总控统筹与交付");
    // Real avatars at card corner use the real botId key.
    const avatar = screen.getByTestId("partner-avatar-designer");
    expect(avatar.getAttribute("data-avatar-source")).toBe("role-default");
    expect(avatar.className).toContain("sfp-avatar-ring");
    // No live sandbox function name from INITIAL_FUNCTIONS leaks.
    const fakeFnName = INITIAL_FUNCTIONS.find((item) => item.id === "fn-requirement-analysis")?.name ?? "需求分析与产品定义";
    expect(screen.queryByText(fakeFnName)).toBeNull();
  });

  it("02. 更换头像：saveAvatar 成功返回 null、失败返回字符串；写入真实 botId 键并提示本机生效", async () => {
    const { install } = createMockServer();
    install();
    render(<LivePartnersPage onOpenSheHome={noop} />);
    await openDesignerDetail();
    fireEvent.click(screen.getByTestId("change-avatar-btn"));
    const dialog = await screen.findByTestId("partner-avatar-dialog");
    expect(dialog.textContent).toContain("头像保存在本机浏览器存储中，本设备所有伙伴页面同步显示");
    fireEvent.click(screen.getByTestId("avatar-choice-2"));
    expect(localStorage.getItem("dsh-superfish:avatar:v1:bot_designer")).toBe("2");
    expect(readAvatar("bot_designer")).toBe(2);
    expect(screen.getByTestId("avatar-save-notice").textContent).toContain("头像已保存在本机（当前设备生效）");
    expect(screen.getByTestId("partner-detail-avatar-designer").getAttribute("data-avatar-source")).toBe("local");
    // saveAvatar truth: null = success, string = error message.
    expect(saveAvatar("bot_designer", "bad value")).toEqual(expect.any(String));
    expect(saveAvatar("bot_designer", null)).toBeNull();
    expect(localStorage.getItem("dsh-superfish:avatar:v1:bot_designer")).toBeNull();
    fireEvent.click(screen.getByTestId("avatar-restore-auto-btn"));
    expect(screen.getByTestId("avatar-save-notice").textContent).toContain("已恢复按角色自动头像");
    fireEvent.click(screen.getByTestId("avatar-editor-close-btn"));
    expect(screen.queryByTestId("partner-avatar-dialog")).toBeNull();
  });

  it("03. 无草稿时保存：先 POST 创建草稿修订再读回，绝不 PATCH 线上版；prediction/criteria 逐字往返", async () => {
    const { state, install } = createMockServer();
    install();
    render(<LivePartnersPage onOpenSheHome={noop} />);
    await openDesignerRevision();
    const workshop = screen.getByTestId("revision-workshop");
    expect(workshop.getAttribute("data-dirty")).toBe("false");

    fireEvent.change(screen.getByTestId("step-name-input"), { target: { value: "改写后的主光源步骤" } });
    expect(screen.getByTestId("revision-workshop").getAttribute("data-dirty")).toBe("true");
    fireEvent.change(screen.getByTestId("criteria-input"), { target: { value: "新步骤验收：暖色面积 ≤ 12%" } });
    fireEvent.click(screen.getByTestId("mid-tab-body"));
    fireEvent.change(screen.getByTestId("body-input"), { target: { value: "新正文：保持海雾明度差。" } });
    fireEvent.change(screen.getByTestId("covers-input"), { target: { value: "封面与封底\n插画光色统一" } });
    fireEvent.change(screen.getByTestId("does-not-cover-input"), { target: { value: "跳过签字直接发布\n改历史签署记录" } });
    fireEvent.click(screen.getByTestId("mid-tab-reasons"));
    fireEvent.change(screen.getByTestId("prediction-input"), { target: { value: "预期：返工率降到 5%" } });
    fireEvent.change(screen.getByTestId("function-criteria-input"), { target: { value: "新总体标准：暖色 ≤ 12%" } });
    fireEvent.click(screen.getByTestId("save-draft-btn"));

    await waitFor(() => {
      expect(screen.getByTestId("workshop-feedback").textContent).toContain("草稿已保存（尚未发布，不影响线上）");
    });
    expect(screen.getByTestId("revision-workshop").getAttribute("data-dirty")).toBe("false");

    const createCalls = callsOf(state, "POST", "/functions/fn-design/revisions", true);
    expect(createCalls).toHaveLength(1);
    const body = createCalls[0]!.body as Record<string, unknown>;
    const steps = body.steps as Record<string, unknown>[];
    expect(steps[0]).toEqual({
      ordinal: 1,
      title: "改写后的主光源步骤",
      instruction: "根据委托原话确定主光源方向与色温。",
      acceptance: "新步骤验收：暖色面积 ≤ 12%",
      evidenceRequired: true,
    });
    expect(Object.keys(steps[0]!).sort()).toEqual(["acceptance", "evidenceRequired", "instruction", "ordinal", "title"]);
    expect(body.predictionJson).toMatchObject({
      summary: "预期：返工率降到 5%",
      criteriaSummary: "新总体标准：暖色 ≤ 12%",
    });
    expect(body.body).toBe("新正文：保持海雾明度差。");
    expect(body.covers).toEqual(["封面与封底", "插画光色统一"]);
    expect(body.doesNotCover).toEqual(["跳过签字直接发布", "改历史签署记录"]);
    // Never patched the online revision or any other revision.
    expect(callsOf(state, "PATCH", "/functions/revisions/", false)).toHaveLength(0);
    expect(screen.queryByText(/已发布 v4/)).toBeNull();
    expect(state.details["fn-design"]!.currentRevisionId).toBe("rev-design-3");

    // Leave to detail and come back: detail re-fetched from server returns identical values.
    fireEvent.click(screen.getByTestId("back-to-detail"));
    await screen.findByTestId("lens-detail-view");
    fireEvent.click(screen.getByTestId("fn-open-rev-fn-design"));
    await screen.findByTestId("revision-workshop");
    fireEvent.click(screen.getByTestId("mid-tab-reasons"));
    expect((screen.getByTestId("prediction-input") as HTMLInputElement).value).toBe("预期：返工率降到 5%");
    expect((screen.getByTestId("function-criteria-input") as HTMLTextAreaElement).value).toBe("新总体标准：暖色 ≤ 12%");
    fireEvent.click(screen.getByTestId("mid-tab-body"));
    expect((screen.getByTestId("body-input") as HTMLTextAreaElement).value).toBe("新正文：保持海雾明度差。");
    expect((screen.getByTestId("covers-input") as HTMLTextAreaElement).value).toBe("封面与封底\n插画光色统一");
    expect((screen.getByTestId("does-not-cover-input") as HTMLTextAreaElement).value).toBe("跳过签字直接发布\n改历史签署记录");
    fireEvent.click(screen.getByTestId("mid-tab-steps"));
    expect((screen.getByTestId("step-name-input") as HTMLInputElement).value).toBe("改写后的主光源步骤");
    expect((screen.getByTestId("criteria-input") as HTMLTextAreaElement).value).toBe("新步骤验收：暖色面积 ≤ 12%");
  });

  it("04. 发布 400 PREDICTION_REQUIRED：人门保留并显示后端原文，不显示已发布；修正后成功才更新线上", async () => {
    const message = "发布职能修订前必须填写非空的 prediction_json（预测收益/观测指标），拒绝空预测上线";
    const { state, install } = createMockServer();
    state.publishFail = { status: 400, code: "PREDICTION_REQUIRED", message };
    install();
    render(<LivePartnersPage onOpenSheHome={noop} />);
    await openDesignerRevision();
    fireEvent.click(screen.getByTestId("submit-publish-btn"));
    await screen.findByTestId("publish-gate");
    fireEvent.click(screen.getByTestId("gate-approve"));
    const errorBox = await screen.findByTestId("publish-error");
    expect(errorBox.getAttribute("role")).toBe("alert");
    expect(errorBox.textContent).toContain("PREDICTION_REQUIRED");
    expect(errorBox.textContent).toContain(message);
    expect(screen.getByTestId("publish-gate")).toBeTruthy();
    expect(screen.queryByText(/已发布 v4/)).toBeNull();
    expect(screen.getByTestId("version-online").textContent).toContain("线上 v3");
    expect(state.details["fn-design"]!.currentRevisionId).toBe("rev-design-3");

    fireEvent.click(screen.getByTestId("publish-error-fix-prediction"));
    expect(screen.queryByTestId("publish-gate")).toBeNull();
    // Navigates to the prediction field.
    await waitFor(() => {
      expect(screen.getByTestId("prediction-input")).toBeTruthy();
    });
    fireEvent.change(screen.getByTestId("prediction-input"), { target: { value: "预期效果：暖色面积稳定在 12% 以内" } });

    state.publishFail = null;
    fireEvent.click(screen.getByTestId("submit-publish-btn"));
    await screen.findByTestId("publish-gate");
    fireEvent.click(screen.getByTestId("gate-approve"));
    await waitFor(() => {
      expect(screen.getByTestId("workshop-feedback").textContent).toContain("已发布 v4");
    });
    expect(screen.queryByTestId("publish-gate")).toBeNull();
    expect(screen.queryByTestId("publish-error")).toBeNull();
    const publishedRev = state.details["fn-design"]!.revisions!.find((rev) => rev.revision === 4)!;
    expect(state.details["fn-design"]!.currentRevisionId).toBe(publishedRev.revisionId);
    expect(state.details["fn-design"]!.status).toBe("published");
    expect(screen.getByTestId("version-online").textContent).toContain("线上 v4");
    const publishes = state.calls.filter((call) => call.method === "POST" && call.path.endsWith("/publish"));
    expect(publishes).toHaveLength(2);
    expect(publishes[1]!.body).toMatchObject({ actor: "owner", publishIntent: "normal" });
    expect("actor" in publishes[1]!.body && String((publishes[1]!.body as { actor: unknown }).actor).startsWith("human")).toBe(false);
  });

  it("05. 保存失败保留 dirty 与用户输入并显示真实错误；恢复后 PATCH 现有 draft，绝不 PATCH 线上", async () => {
    const { state, install } = createMockServer();
    installDraftOnDesign(state, "初始草稿步骤名");
    state.updateFail = { status: 500, code: "INTERNAL_ERROR", message: "数据库暂时不可写" };
    install();
    render(<LivePartnersPage onOpenSheHome={noop} />);
    await openDesignerRevision();
    const nameInput = screen.getByTestId("step-name-input") as HTMLInputElement;
    expect(nameInput.value).toBe("初始草稿步骤名");
    fireEvent.change(nameInput, { target: { value: "用户改写但保存失败的步骤" } });
    fireEvent.click(screen.getByTestId("save-draft-btn"));
    const err = await screen.findByTestId("workshop-error");
    expect(err.getAttribute("role")).toBe("alert");
    expect(err.textContent).toContain("数据库暂时不可写");
    expect((screen.getByTestId("step-name-input") as HTMLInputElement).value).toBe("用户改写但保存失败的步骤");
    expect(screen.getByTestId("revision-workshop").getAttribute("data-dirty")).toBe("true");
    expect(screen.queryByTestId("workshop-feedback")).toBeNull();

    state.updateFail = null;
    fireEvent.click(screen.getByTestId("save-draft-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("workshop-feedback").textContent).toContain("草稿已保存（尚未发布，不影响线上）");
    });
    expect(screen.getByTestId("revision-workshop").getAttribute("data-dirty")).toBe("false");
    const patches = callsOf(state, "PATCH", "/functions/revisions/rev-design-4", true);
    expect(patches.length).toBeGreaterThanOrEqual(2);
    expect(callsOf(state, "PATCH", "/functions/revisions/rev-design-3", true)).toHaveLength(0);
    expect(callsOf(state, "POST", "/functions/fn-design/revisions", true)).toHaveLength(0);
  });

  it("06. 步骤 5 字段 / predictionJson 往返 / 边界 contextJson 读取（纯函数）", () => {
    const base = {
      prediction: "预期逐字：返工率降到 5%",
      criteria: "总体标准逐字：暖色 ≤ 12% 且海雾明度差 ≤ 15%",
      steps: [
        { id: "local-1", name: "标题A", type: "理解与提取" as const, prompt: "指令A", references: ["假参考"], criteria: "验收A", evidenceRequired: true },
        { id: "local-2", name: "标题B", type: "理解与提取" as const, prompt: "指令B", references: [], criteria: "验收B", evidenceRequired: false },
      ],
      body: "正文",
      covers: ["覆盖一", " 覆盖一 ", "覆盖二"],
      doesNotCover: ["不覆盖一"],
      whyChange: "理由",
      tests: [],
    };
    const json = buildPredictionJson(base, { summary: "旧值", criteriaSummary: "旧标准", target: "保留我" });
    // Legacy text keys are folded into summary/criteriaSummary and removed so a
    // later clear cannot resurrect an old goal/target/note value.
    expect(json).toEqual({
      summary: "预期逐字：返工率降到 5%",
      criteriaSummary: "总体标准逐字：暖色 ≤ 12% 且海雾明度差 ≤ 15%",
    });
    expect(readPredictionFields(json)).toEqual({ prediction: base.prediction, criteria: base.criteria });
    expect(readPredictionFields(buildPredictionJson({ prediction: "", criteria: "" }, { target: "仅此键" }))).toEqual({
      prediction: "",
      criteria: "",
    });
    // Explicit clear of a legacy-only prediction stays cleared after read-back.
    const legacyCleared = buildPredictionJson({ prediction: "", criteria: "新标准\n" }, { summary: "旧", goal: "旧目标", criteriaSummary: "旧标准" });
    expect(legacyCleared).toEqual({ criteriaSummary: "新标准\n" });
    expect(readPredictionFields(legacyCleared)).toEqual({ prediction: "", criteria: "新标准\n" });
    // Whitespace/newlines in the two editable fields are kept verbatim.
    const whitespace = buildPredictionJson({ prediction: "预期第一行\n预期第二行\n", criteria: "标准第一行\n标准第二行\n" });
    expect(readPredictionFields(whitespace)).toEqual({
      prediction: "预期第一行\n预期第二行\n",
      criteria: "标准第一行\n标准第二行\n",
    });
    expect(buildPredictionJson({ prediction: "", criteria: "" })).toEqual({ summary: PREDICTION_FALLBACK });
    expect(readPredictionFields(buildPredictionJson({ prediction: "", criteria: "" }))).toEqual({ prediction: "", criteria: "" });

    const steps = stepsToBackend(base);
    expect(steps).toEqual([
      { ordinal: 1, title: "标题A", instruction: "指令A", acceptance: "验收A", evidenceRequired: true },
      { ordinal: 2, title: "标题B", instruction: "指令B", acceptance: "验收B", evidenceRequired: false },
    ]);
    for (const step of steps) expect(Object.keys(step).sort()).toEqual(["acceptance", "evidenceRequired", "instruction", "ordinal", "title"]);
    const padded = stepsToBackend({
      ...base,
      steps: [{ ...base.steps[0]!, name: "标题带换行\n", prompt: "指令带换行\n", criteria: "标准带换行\n" }],
    });
    expect(padded[0]).toMatchObject({ title: "标题带换行\n", instruction: "指令带换行\n", acceptance: "标准带换行\n" });

    // Mapper reads criteria/prediction from predictionJson and boundary from contextJson.
    const detail = {
      functionId: "fn-map",
      name: "映射职能",
      status: "published",
      currentRevisionId: "rev-2",
      revision: 2,
      body: "线上正文",
      steps: [makeStep({ stepId: "s1", ordinal: 1, title: "线上步骤", acceptance: "线上标准" })],
      cases: [],
      mountedBots: [],
      revisions: [
        makeRevision({
          revisionId: "rev-2",
          revision: 2,
          status: "published",
          body: "线上正文",
          steps: [makeStep({ stepId: "s1", ordinal: 1, title: "线上步骤", acceptance: "线上标准" })],
          predictionJson: { summary: "线上预期", criteriaSummary: "线上总体标准" },
          contextJson: { covers: ["线上覆盖"], doesNotCover: ["线上不覆盖"] },
          publishedAt: "2026-12-20T10:00:00Z",
        }),
        makeRevision({
          revisionId: "rev-3",
          revision: 3,
          status: "draft",
          body: "草稿正文",
          steps: [
            makeStep({
              stepId: "s3",
              ordinal: 1,
              title: "草稿步骤",
              instruction: "草稿指令",
              acceptance: "草稿标准",
              evidenceRequired: false,
              // extra unknown keys must be ignored, never persisted back
              ...( { type: "fake", references: ["fake"] } as Record<string, unknown>),
            }),
          ],
          whyChange: "草稿理由",
          predictionJson: { summary: "草稿预期", criteriaSummary: "草稿总体标准" },
          contextJson: { covers: ["草稿覆盖"], doesNotCover: ["草稿不覆盖"] },
        }),
      ],
    };
    const mapped = mapFunctionDetail(detail as never, "designer");
    expect(mapped.draftState.prediction).toBe("草稿预期");
    expect(mapped.draftState.criteria).toBe("草稿总体标准");
    expect(mapped.draftState.covers).toEqual(["草稿覆盖"]);
    expect(mapped.draftState.doesNotCover).toEqual(["草稿不覆盖"]);
    expect(mapped.draftState.steps[0]!.evidenceRequired).toBe(false);
    expect(mapped.snapshot?.prediction).toBe("线上预期");
    expect(mapped.snapshot?.criteria).toBe("线上总体标准");
    expect(mapped.snapshot?.covers).toEqual(["线上覆盖"]);
    expect(mapped.func.draftRevisionId).toBe("rev-3");
    expect(mapped.func.draftRevisionStatus).toBe("draft");
  });

  it("07. 多处验收标准修改：发布前检查与底部人门逐条列出旧→新全文（总体优先、首项 testid 不变）", async () => {
    const { state, install } = createMockServer();
    installDraftOnDesign(state, "草稿改写的主光源步骤");
    install();
    render(<LivePartnersPage onOpenSheHome={noop} />);
    await openDesignerRevision();
    fireEvent.click(screen.getByTestId("main-tab-review"));
    expect(screen.getByTestId("preflight-state").textContent).toContain("验收标准变更 3 处");
    expect(screen.getByTestId("preflight-criteria-old-0").textContent).toBe("海雾明度差 ≤ 15%，暖色面积占比 ≤ 20%");
    expect(screen.getByTestId("preflight-criteria-new-0").textContent).toBe("草稿总体标准：暖色面积 ≤ 12%");
    expect(screen.getByTestId("preflight-criteria-old-1").textContent).toBe("海雾明度差 ≤ 15%，暖色面积占比 ≤ 20%");
    expect(screen.getByTestId("preflight-criteria-new-1").textContent).toBe("新步骤标准：暖色面积 ≤ 12%");
    expect(screen.getByTestId("preflight-criteria-old-2").textContent).toBe("远景与海雾交界没有脏灰");
    expect(screen.getByTestId("preflight-criteria-new-2").textContent).toBe("新远景标准：交界无脏灰");

    fireEvent.click(screen.getByTestId("submit-publish-btn"));
    const gate = await screen.findByTestId("publish-gate");
    expect(gate.textContent).toContain("验收标准变更 · 需你签字确认");
    expect(screen.getByTestId("criteria-old").textContent).toBe("海雾明度差 ≤ 15%，暖色面积占比 ≤ 20%");
    expect(screen.getByTestId("criteria-new").textContent).toBe("草稿总体标准：暖色面积 ≤ 12%");
    expect(screen.getByTestId("criteria-old-extra-1").textContent).toBe("海雾明度差 ≤ 15%，暖色面积占比 ≤ 20%");
    expect(screen.getByTestId("criteria-new-extra-1").textContent).toBe("新步骤标准：暖色面积 ≤ 12%");
    expect(screen.getByTestId("criteria-old-extra-2").textContent).toBe("远景与海雾交界没有脏灰");
    expect(screen.getByTestId("criteria-new-extra-2").textContent).toBe("新远景标准：交界无脏灰");
    // No confirmation yet: still nothing published.
    expect(state.details["fn-design"]!.currentRevisionId).toBe("rev-design-3");
    fireEvent.click(screen.getByTestId("gate-edit-more"));
    expect(screen.queryByTestId("publish-gate")).toBeNull();
  });

  it("08. 线上对照只读锁定：展示干净已发布快照，草稿字样不泄露，起草/合并按钮禁用；回滚需理由与 3 必填参数", async () => {
    const { state, install } = createMockServer();
    installDraftOnDesign(state, "草稿改写的主光源步骤");
    install();
    render(<LivePartnersPage onOpenSheHome={noop} />);
    await openDesignerRevision();
    expect((screen.getByTestId("step-name-input") as HTMLInputElement).value).toBe("草稿改写的主光源步骤");
    fireEvent.click(screen.getByTestId("version-online"));
    expect((screen.getByTestId("step-name-input") as HTMLInputElement).value).toBe("确定主光源与色温");
    expect((screen.getByTestId("step-name-input") as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByTestId("ai-draft-btn") as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId("merge-fn-btn") as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId("workshop-status").textContent).toContain("只读");
    // Switch back: draft edits are intact.
    fireEvent.click(screen.getByTestId("version-draft"));
    expect((screen.getByTestId("step-name-input") as HTMLInputElement).value).toBe("草稿改写的主光源步骤");
    expect((screen.getByTestId("ai-draft-btn") as HTMLButtonElement).disabled).toBe(false);

    // Rollback lives in version history (tests / diff tab) with inline confirm + reason.
    fireEvent.click(screen.getByTestId("main-tab-tests"));
    const history = screen.getByTestId("version-history");
    const rollback = within(history).getByTestId("rollback-btn");
    expect(rollback.textContent).toBe("回滚线上到 v2");
    fireEvent.click(rollback);
    expect(screen.getByTestId("rollback-strip").textContent).toContain("确认将线上职能回退到 v2");
    expect(screen.getByTestId("rollback-reason-input")).toBeTruthy();
    fireEvent.change(screen.getByTestId("rollback-reason-input"), { target: { value: "回退到上一版稳定稿" } });
    fireEvent.click(screen.getByTestId("rollback-confirm"));
    await waitFor(() => {
      expect(screen.getByTestId("workshop-feedback").textContent).toContain("已回滚线上到 v2");
    });
    const rollbacks = callsOf(state, "POST", "/functions/fn-design/rollback", true);
    expect(rollbacks).toHaveLength(1);
    expect(rollbacks[0]!.body).toMatchObject({
      targetRevisionId: "rev-design-2",
      expectedCurrentRevisionId: "rev-design-3",
      reason: "回退到上一版稳定稿",
    });
    expect(state.details["fn-design"]!.currentRevisionId).toBe("rev-design-2");
  });

  it("09. 登记试用结果与添加测试题走真实接口；界面明确手动登记不自动跑分", async () => {
    const { state, install } = createMockServer();
    install();
    render(<LivePartnersPage onOpenSheHome={noop} />);
    await openDesignerRevision();
    fireEvent.click(screen.getByTestId("main-tab-tests"));
    expect(screen.getByTestId("honest-line").textContent).toContain("手动登记");
    fireEvent.click(screen.getByTestId("submit-test-btn"));
    await screen.findByTestId("outcome-form");
    fireEvent.click(screen.getByTestId("outcome-fail"));
    fireEvent.change(screen.getByTestId("outcome-note-input"), { target: { value: "第二次修改漏掉了暖色上限检查" } });
    fireEvent.click(screen.getByTestId("outcome-submit-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("workshop-feedback").textContent).toContain("已登记这次试用结果（仅记录，不触发自动模型评分）");
    });
    const outcomes = callsOf(state, "POST", "/functions/fn-design/outcome", true);
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]!.body).toMatchObject({ success: false, note: "第二次修改漏掉了暖色上限检查" });
    expect((outcomes[0]!.body as Record<string, unknown>).revisionId).toBe("rev-design-3");

    fireEvent.click(screen.getByTestId("test-set-negative"));
    expect(screen.getByText("甜腻橙黄海报")).toBeTruthy();
    fireEvent.click(screen.getByTestId("add-case-btn"));
    await screen.findByTestId("add-case-form");
    fireEvent.click(screen.getByTestId("case-kind-negative"));
    fireEvent.change(screen.getByTestId("case-title-input"), { target: { value: "纯蓝无层次的封面" } });
    fireEvent.change(screen.getByTestId("case-input-input"), { target: { value: "给我一张只有单一冷蓝的封面" } });
    fireEvent.change(screen.getByTestId("case-expected-input"), { target: { value: "保留冷暖对比" } });
    fireEvent.change(screen.getByTestId("case-avoid-input"), { target: { value: "整张画面只有单一冷蓝" } });
    fireEvent.click(screen.getByTestId("case-submit-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("workshop-feedback").textContent).toContain("测试题已保存到职能用例库");
    });
    const caseCalls = callsOf(state, "POST", "/functions/fn-design/cases", true);
    expect(caseCalls).toHaveLength(1);
    expect(caseCalls[0]!.body).toMatchObject({
      kind: "negative",
      title: "纯蓝无层次的封面",
      input: { text: "给我一张只有单一冷蓝的封面" },
      expectedBehavior: "保留冷暖对比",
      avoidBehavior: "整张画面只有单一冷蓝",
    });
    await waitFor(() => expect(screen.getByText("纯蓝无层次的封面")).toBeTruthy());
    // Real backend /cases currently drops b.input: opening the new case shows
    // an explicit explanation instead of a blank input paragraph.
    const newCase = state.details["fn-design"]!.cases!.find((item) => item.title === "纯蓝无层次的封面")!;
    fireEvent.click(screen.getByTestId(`test-case-${newCase.caseId}`));
    await screen.findByTestId("test-detail");
    expect(screen.getByTestId("test-input-empty-hint").textContent).toContain("当前后端 /cases 接口未落 input 字段");
  });

  it("10. AI 起草与合并走真实异步/事务接口：结果停在审阅中修订，不自动发布", async () => {
    const { state, install } = createMockServer();
    install();
    render(<LivePartnersPage onOpenSheHome={noop} />);
    await openDesignerRevision();
    // Merge targets a proposed revision (never publishes directly) and carries
    // the current draft's body/steps (K-07).
    fireEvent.click(screen.getByTestId("merge-fn-btn"));
    await screen.findByTestId("draft-tools-dialog");
    fireEvent.click(screen.getByTestId("draft-tab-merge"));
    fireEvent.click(screen.getByTestId("merge-candidate-fn-eng"));
    fireEvent.change(screen.getByTestId("merge-why-input"), { target: { value: "收敛重叠的检查步骤" } });
    fireEvent.click(screen.getByTestId("merge-confirm-btn"));
    await waitFor(() => expect(screen.queryByTestId("draft-tools-dialog")).toBeNull());
    const merges = callsOf(state, "POST", "/functions/merge", true);
    expect(merges).toHaveLength(1);
    expect(merges[0]!.body).toMatchObject({
      targetFunctionId: "fn-design",
      sourceFunctionIds: ["fn-eng"],
      targetStatus: "proposed",
      whyChange: "收敛重叠的检查步骤",
    });
    const mergeBody = merges[0]!.body as Record<string, unknown>;
    expect(String(mergeBody.body)).toContain("旧正文：保持海雾明度差");
    expect(String(mergeBody.body)).toContain("## 合并自职能：实现与重构");
    const mergeSteps = mergeBody.steps as Array<Record<string, unknown>>;
    expect(mergeSteps.map((step) => step.title)).toEqual(["确定主光源与色温", "铺陈海雾底色与远景", "实现核心逻辑"]);
    expect(mergeBody.covers).toEqual(expect.arrayContaining(["诗集封面与封底", "功能实现"]));
    expect(mergeBody.predictionJson).toMatchObject({ summary: "暖色面积稳定在 20% 以内" });
    await waitFor(() => expect(screen.getByTestId("workshop-feedback").textContent).toContain("已合并到待审阅修订"));
    expect(await screen.findByTestId("proposed-banner")).toBeTruthy();
    expect(screen.getByTestId("proposed-banner").textContent).toContain("正在审阅中");
    expect((screen.getByTestId("step-name-input") as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByTestId("ai-draft-btn") as HTMLButtonElement).disabled).toBe(true);
    expect(state.details["fn-design"]!.currentRevisionId).toBe("rev-design-3");
    expect(callsOf(state, "POST", "/functions/revisions/", false).filter((c) => c.path.endsWith("/publish"))).toHaveLength(0);
    // Real store.mergeFunctions writes `mergedFrom` (not `mergeSourceIds`).
    const mergedProposal = [...state.details["fn-design"]!.revisions!]
      .sort((a, b) => b.revision - a.revision)
      .find((rev) => rev.status === "proposed")!;
    expect(mergedProposal.contextJson).toMatchObject({
      proposalKind: "merge",
      mergeStrategy: "deep_copy",
      mergedFrom: ["fn-eng"],
    });
    expect("mergeSourceIds" in (mergedProposal.contextJson ?? {})).toBe(false);
    // Based on the proposed revision, create a new draft (does not touch the online revision).
    fireEvent.click(screen.getByTestId("proposed-new-draft-btn"));
    await waitFor(() => expect((screen.getByTestId("step-name-input") as HTMLInputElement).disabled).toBe(false));
    const draftsAfter = state.details["fn-design"]!.revisions!.filter((rev) => rev.status === "draft");
    expect(draftsAfter.length).toBeGreaterThanOrEqual(1);
    const copiedMerge = draftsAfter.sort((a, b) => b.revision - a.revision)[0]!;
    expect(copiedMerge.contextJson).toMatchObject({
      proposalKind: "merge",
      mergeSourceIds: ["fn-eng"],
      mergeStrategy: "deep_copy",
    });
    expect(copiedMerge.steps?.map((step) => step.title)).toEqual(["确定主光源与色温", "铺陈海雾底色与远景", "实现核心逻辑"]);
    expect((screen.getByTestId("step-name-input") as HTMLInputElement).value).toBe("确定主光源与色温");
    expect(state.details["fn-design"]!.currentRevisionId).toBe("rev-design-3");

    // AI 起草「废弃」: real task creates a proposed revision; copying its
    // proposalKind lets the eventual publish send publishIntent:"deprecate".
    fireEvent.click(screen.getByTestId("ai-draft-btn"));
    await screen.findByTestId("draft-tools-dialog");
    fireEvent.change(screen.getByTestId("ai-why-input"), { target: { value: "把暖色上限检查写得更细" } });
    fireEvent.click(screen.getByTestId("ai-kind-deprecate"));
    fireEvent.click(screen.getByTestId("ai-start-btn"));
    const card = await screen.findByTestId("ai-proposal-card");
    await waitFor(() => expect(card.textContent).toContain("已完成"));
    const aiCalls = callsOf(state, "POST", "/functions/fn-design/draft-ai", true);
    expect(aiCalls).toHaveLength(1);
    expect(aiCalls[0]!.body).toMatchObject({ proposalKind: "deprecate", whyChange: "把暖色上限检查写得更细" });
    const adopt = screen.getByTestId("ai-adopt-btn") as HTMLButtonElement;
    expect(adopt.disabled).toBe(false);
    fireEvent.click(adopt);
    await waitFor(() => expect(screen.queryByTestId("draft-tools-dialog")).toBeNull());
    await waitFor(() => expect(screen.getByTestId("workshop-feedback").textContent).toContain("已刷新职能详情"));
    // The newer proposed deprecate revision is now the displayed one (read-only).
    expect((screen.getByTestId("step-name-input") as HTMLInputElement).disabled).toBe(true);
    const proposedDeprecate = [...state.details["fn-design"]!.revisions!]
      .sort((a, b) => b.revision - a.revision)
      .find((rev) => rev.status === "proposed")!;
    expect(proposedDeprecate.contextJson).toMatchObject({ proposalKind: "deprecate" });
    fireEvent.click(screen.getByTestId("proposed-new-draft-btn"));
    await waitFor(() => expect((screen.getByTestId("step-name-input") as HTMLInputElement).disabled).toBe(false));
    const deprecateDraft = [...state.details["fn-design"]!.revisions!]
      .filter((rev) => rev.status === "draft")
      .sort((a, b) => b.revision - a.revision)[0]!;
    expect(deprecateDraft.contextJson).toMatchObject({ proposalKind: "deprecate" });
    fireEvent.click(screen.getByTestId("submit-publish-btn"));
    await screen.findByTestId("gate-approve");
    fireEvent.click(screen.getByTestId("gate-approve"));
    await waitFor(() => expect(screen.getByTestId("workshop-feedback").textContent).toContain("已发布 v"));
    const publishes = state.calls.filter((call) => call.method === "POST" && call.path.endsWith("/publish"));
    expect(publishes).toHaveLength(1);
    expect(publishes[0]!.body).toMatchObject({ publishIntent: "deprecate" });
    expect(state.details["fn-design"]!.status).toBe("deprecated");
  });

  it("11. 新建/编辑伙伴：角色契约 3 字段真实 PATCH version，冻结时省略 avoidText；bio 走 n1 PATCH", async () => {
    const { state, install } = createMockServer();
    install();
    render(<LivePartnersPage onOpenSheHome={noop} />);
    await screen.findByTestId("partner-card-wrap-designer");
    fireEvent.click(screen.getByTestId("new-partner-btn"));
    await screen.findByTestId("partner-editor-dialog");
    fireEvent.change(screen.getByTestId("partner-name-input"), { target: { value: "测试伙伴甲" } });
    fireEvent.change(screen.getByTestId("partner-bio-input"), { target: { value: "负责测试职责" } });
    fireEvent.change(screen.getByTestId("when-text-input"), { target: { value: "需要测试时" } });
    fireEvent.change(screen.getByTestId("expected-text-input"), { target: { value: "先写可复核用例" } });
    fireEvent.change(screen.getByTestId("avoid-text-input"), { target: { value: "不得跳过复核" } });
    fireEvent.click(screen.getByTestId("partner-save-btn"));
    await waitFor(() => expect(screen.queryByTestId("partner-editor-dialog")).toBeNull());
    const botCreates = callsOf(state, "POST", "/bots", true);
    expect(botCreates).toHaveLength(1);
    expect(botCreates[0]!.body).toMatchObject({
      name: "测试伙伴甲",
      whenText: "需要测试时",
      expectedText: "先写可复核用例",
      avoidText: "不得跳过复核",
    });
    const createdId = state.bots.find((bot) => bot.name === "测试伙伴甲")!.botId;
    expect(state.bots.find((bot) => bot.botId === createdId)!.currentVersion!.whenText).toBe("需要测试时");
    const n1Patches = callsOf(state, "PATCH", `/n1/bots/${createdId}`, true);
    expect(n1Patches).toHaveLength(1);
    expect(n1Patches[0]!.body).toEqual({ bio: "负责测试职责" });
    await waitFor(() => expect(screen.getAllByText("测试伙伴甲").length).toBeGreaterThan(0));

    // Edit the frozen designer: avoidText is disabled and omitted from PATCH body.
    fireEvent.click(screen.getByTestId("partner-open-designer"));
    await screen.findByTestId("lens-detail-view");
    fireEvent.click(screen.getByTestId("edit-partner-btn"));
    await screen.findByTestId("partner-editor-dialog");
    expect((screen.getByTestId("avoid-text-input") as HTMLTextAreaElement).disabled).toBe(true);
    expect(screen.getByTestId("avoid-frozen-note").textContent).toContain("已锁定");
    fireEvent.change(screen.getByTestId("partner-bio-input"), { target: { value: "新的职责简介" } });
    fireEvent.change(screen.getByTestId("when-text-input"), { target: { value: "需要设计封面时" } });
    fireEvent.change(screen.getByTestId("expected-text-input"), { target: { value: "先定光色再落笔" } });
    fireEvent.click(screen.getByTestId("partner-save-btn"));
    await waitFor(() => expect(screen.queryByTestId("partner-editor-dialog")).toBeNull());
    const versionCalls = callsOf(state, "PATCH", "/bots/bot_designer/version", true);
    expect(versionCalls).toHaveLength(1);
    const versionBody = versionCalls[0]!.body as Record<string, unknown>;
    expect(versionBody.whenText).toBe("需要设计封面时");
    expect(versionBody.expectedText).toBe("先定光色再落笔");
    expect("avoidText" in versionBody).toBe(false);
    const bioCalls = callsOf(state, "PATCH", "/n1/bots/bot_designer", true);
    expect(bioCalls).toHaveLength(1);
    expect(bioCalls[0]!.body).toEqual({ bio: "新的职责简介" });
    await waitFor(() => expect(screen.getByTestId("lens-detail-view").textContent).toContain("新的职责简介"));
  });

  it("12. 人设与记忆：长期设定真实读写、记忆桶真实分类、AI 可见开关走 PATCH visibility", async () => {
    const { state, install } = createMockServer();
    install();
    render(<LivePartnersPage onOpenSheHome={noop} />);
    await openDesignerDetail();
    fireEvent.click(screen.getByTestId("detail-tab-memory"));
    await waitFor(() => {
      expect((screen.getByTestId("principles-input") as HTMLTextAreaElement).value).toBe(
        "先读原话里的情绪与硬要求，再动笔排布光色。",
      );
    });
    const titleInput = screen.getByTestId("long-term-title-input") as HTMLInputElement;
    expect(titleInput.value).toBe("长期设定");
    // Real memory categories: long term + project shared.
    expect(screen.getByTestId("memory-bucket-长期记忆")).toBeTruthy();
    expect(screen.getByTestId("memory-bucket-海光诗集 · 共享")).toBeTruthy();
    expect(screen.getByTestId("memory-item-mem_shared_1").textContent).toContain("诗集主色规范");
    fireEvent.click(document.getElementById("mem-switch-mem_shared_1")!);
    await waitFor(() => {
      expect(screen.getByTestId("memory-item-mem_shared_1").textContent).toContain("对 AI 隐藏");
    });
    const visCalls = callsOf(state, "PATCH", "/memories/mem_shared_1/visibility", true);
    expect(visCalls).toHaveLength(1);
    expect(visCalls[0]!.body).toMatchObject({ aiVisible: false });

    fireEvent.change(screen.getByTestId("principles-input"), { target: { value: "新的长期原则：先核对硬约束" } });
    fireEvent.click(screen.getByTestId("save-principles-btn"));
    await waitFor(() => {
      expect(screen.getByTestId("principles-notice").textContent).toContain("已保存为长期记忆的新版本");
    });
    const ltUpdates = callsOf(state, "POST", "/w3/partner/bots/bot_designer/long-term/mem_lt_1", true);
    expect(ltUpdates).toHaveLength(1);
    expect(ltUpdates[0]!.body).toMatchObject({
      title: "长期设定",
      body: "新的长期原则：先核对硬约束",
      updatedAt: "2026-12-20T09:00:00Z",
    });
    await waitFor(() => {
      expect((screen.getByTestId("principles-input") as HTMLTextAreaElement).value).toBe("新的长期原则：先核对硬约束");
    });
    // New entry id was produced by the backend and the editor switched to it.
    expect(callsOf(state, "GET", "/w3/partner/bots/bot_designer/long-term/", false).some((c) => c.path !== "/long-term/mem_lt_1")).toBe(true);

    fireEvent.click(screen.getByTestId("memory-receipts-btn"));
    await screen.findByTestId("receipt-list");
    expect(screen.getByTestId("receipt-list").textContent).toContain("海光诗集封面讨论");
    expect(screen.getByTestId("receipt-list").textContent).toContain("诗集主色规范");
    // Time comes from the batch ts (not generatedAt / read time).
    expect(screen.getByTestId("receipt-list").textContent).toContain("2026-12-29 10:20");
    expect(screen.getByTestId("receipt-list").textContent).not.toContain("2026-12-30 20:00");
  });

  it("13. 权限摘要只读：来自 policies.list 过滤本伙伴，不挂可写 BotPolicyPanel；去设置跳转真实 section", async () => {
    const { state, install } = createMockServer();
    install();
    const onOpenSettings = vi.fn();
    render(<LivePartnersPage onOpenSheHome={noop} onOpenSettings={onOpenSettings} />);
    await openDesignerDetail();
    fireEvent.click(screen.getByTestId("detail-tab-perm"));
    await screen.findByText("library.read");
    const perm = screen.getByTestId("detail-lens-perm");
    expect(perm.textContent).toContain("library.read");
    expect(perm.textContent).toContain("项目范围");
    expect(perm.textContent).toContain("允许");
    expect(perm.textContent).toContain("message.send_external");
    expect(perm.textContent).toContain("全局范围");
    expect(perm.textContent).toContain("拒绝");
    expect(perm.textContent).not.toContain("code.exec");
    expect(perm.textContent).not.toContain("工作线");
    expect(perm.textContent).not.toContain("保存策略");
    expect(within(perm).queryByRole("button", { name: /添加|撤销|保存/ })).toBeNull();
    fireEvent.click(screen.getByTestId("perm-go-settings"));
    expect(onOpenSettings).toHaveBeenCalledWith("security");
    expect(callsOf(state, "GET", "/policies", true).length).toBeGreaterThan(0);
  });

  it("14. 深链 navTarget：定位伙伴与页签、同 seq 不重放、未知伙伴提示、dirty 走单层离开守卫", async () => {
    const { state, install } = createMockServer();
    install();
    const handled = vi.fn();
    const { rerender } = render(
      <LivePartnersPage onOpenSheHome={noop} navTarget={{ botId: "bot_designer", tab: "permissions", seq: 1 }} onNavTargetHandled={handled} />,
    );
    await screen.findByTestId("detail-lens-perm");
    expect(screen.getByTestId("detail-tab-perm").getAttribute("aria-selected")).toBe("true");
    expect(screen.getByTestId("lens-detail-view").textContent).toContain("体验设计师");
    await waitFor(() => expect(handled).toHaveBeenCalledWith(1));
    rerender(
      <LivePartnersPage onOpenSheHome={noop} navTarget={{ botId: "bot_designer", tab: "permissions", seq: 1 }} onNavTargetHandled={handled} />,
    );
    expect(handled.mock.calls.filter((call) => call[0] === 1)).toHaveLength(1);

    // Unknown bot: honest notice, ack anyway.
    rerender(
      <LivePartnersPage onOpenSheHome={noop} navTarget={{ botId: "bot_missing", seq: 2 }} onNavTargetHandled={handled} />,
    );
    await waitFor(() => expect(screen.getByTestId("nav-notice").textContent).toContain("未找到这位伙伴"));
    expect(handled).toHaveBeenCalledWith(2);

    // Enter revision, make it dirty, then a new deep link triggers the single-layer guard.
    rerender(<LivePartnersPage onOpenSheHome={noop} onNavTargetHandled={handled} />);
    fireEvent.click(screen.getByTestId("detail-tab-functions"));
    fireEvent.click(screen.getByTestId("fn-open-rev-fn-design"));
    await screen.findByTestId("revision-workshop");
    fireEvent.change(screen.getByTestId("step-name-input"), { target: { value: "未保存的深链守卫草稿" } });
    rerender(
      <LivePartnersPage onOpenSheHome={noop} navTarget={{ botId: "bot_engineer", tab: "functions", seq: 3 }} onNavTargetHandled={handled} />,
    );
    await screen.findByTestId("leave-guard-dialog");
    expect(document.querySelectorAll('[role="dialog"]').length).toBe(1);
    fireEvent.click(screen.getByTestId("leave-guard-cancel"));
    expect(screen.getByTestId("revision-workshop")).toBeTruthy();
    expect((screen.getByTestId("step-name-input") as HTMLInputElement).value).toBe("未保存的深链守卫草稿");
    expect(handled).toHaveBeenCalledWith(3);

    // New seq re-enters the guard; save-then-leave awaits the real create call and then navigates.
    rerender(
      <LivePartnersPage onOpenSheHome={noop} navTarget={{ botId: "bot_engineer", tab: "functions", seq: 4 }} onNavTargetHandled={handled} />,
    );
    await screen.findByTestId("leave-guard-dialog");
    fireEvent.click(screen.getByTestId("leave-guard-save"));
    await screen.findByTestId("lens-detail-view");
    expect(screen.getByTestId("lens-detail-view").textContent).toContain("测试专用工程师乙");
    expect(handled).toHaveBeenCalledWith(4);
    const creates = callsOf(state, "POST", "/functions/fn-design/revisions", true);
    expect(creates.length).toBeGreaterThanOrEqual(1);
    expect((creates[creates.length - 1]!.body as { steps?: { title?: string }[] }).steps?.[0]?.title).toBe("未保存的深链守卫草稿");
  });

  it("15. 外部 registerLeaveGuard 注册与卸载；草稿跨镜头/跨伙伴切回仍保留", async () => {
    const { state, install } = createMockServer();
    install();
    let guard: ((proceed: () => void, reason?: string) => void) | null = null;
    const dispose = vi.fn();
    const registerLeaveGuard = vi.fn((fn: (proceed: () => void, reason?: string) => void) => {
      guard = fn;
      return dispose;
    });
    const { unmount } = render(<LivePartnersPage onOpenSheHome={noop} registerLeaveGuard={registerLeaveGuard} />);
    await openDesignerRevision();
    fireEvent.change(screen.getByTestId("step-name-input"), { target: { value: "跨镜头保留的草稿步骤" } });
    // Switching to another top-level tab triggers the single guard; cancel keeps the edit.
    fireEvent.click(screen.getByTestId("lens-all"));
    await screen.findByTestId("leave-guard-dialog");
    fireEvent.click(screen.getByTestId("leave-guard-cancel"));
    expect((screen.getByTestId("step-name-input") as HTMLInputElement).value).toBe("跨镜头保留的草稿步骤");
    // External guard (top-bar navigation): shows the same single guard; discard restores saved baseline.
    const proceed = vi.fn();
    guard!(proceed, "切换一级页签");
    await screen.findByTestId("leave-guard-dialog");
    fireEvent.click(screen.getByTestId("leave-guard-discard"));
    expect(proceed).toHaveBeenCalledTimes(1);
    expect((screen.getByTestId("step-name-input") as HTMLInputElement).value).toBe("确定主光源与色温");
    unmount();
    expect(dispose).toHaveBeenCalled();
    expect(state.details["fn-design"]!.currentRevisionId).toBe("rev-design-3");
  });

  it("16. 新建职能（POST /functions → 首个修订）与导入职能（POST /functions/import）真实落库并可打开", async () => {
    const { state, install } = createMockServer();
    install();
    render(<LivePartnersPage onOpenSheHome={noop} />);
    await openDesignerDetail();
    fireEvent.click(screen.getByTestId("new-function-btn"));
    await screen.findByTestId("new-function-dialog");
    fireEvent.change(screen.getByTestId("new-function-name-input"), { target: { value: "测试专用职能" } });
    fireEvent.change(screen.getByTestId("new-function-summary-input"), { target: { value: "专门用来测试新建流程" } });
    fireEvent.change(screen.getByTestId("new-function-first-step-input"), { target: { value: "先列出验收要点" } });
    fireEvent.click(screen.getByTestId("new-function-submit-btn"));
    await screen.findByTestId("revision-workshop");
    const fnCreates = callsOf(state, "POST", "/functions", true);
    expect(fnCreates).toHaveLength(1);
    const fnBody = fnCreates[0]!.body as Record<string, unknown>;
    expect(fnBody.name).toBe("测试专用职能");
    expect(fnBody.summary).toBe("专门用来测试新建流程");
    expect(String(fnBody.slug)).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
    const newId = Object.keys(state.details).find((id) => state.details[id]!.name === "测试专用职能")!;
    // Real POST /functions already created draft revision 1 and pointed
    // current_revision_id at it: the first step fills that revision by PATCH
    // instead of leaving an orphan draft and creating a second revision.
    const createdDetail = state.details[newId]!;
    expect(createdDetail.revisions).toHaveLength(1);
    const firstRevId = createdDetail.revisions![0]!.revisionId;
    expect(createdDetail.currentRevisionId).toBe(firstRevId);
    expect(callsOf(state, "POST", `/functions/${newId}/revisions`, true)).toHaveLength(0);
    const firstPatch = callsOf(state, "PATCH", `/functions/revisions/${firstRevId}`, true);
    expect(firstPatch).toHaveLength(1);
    expect((firstPatch[0]!.body as { steps: Array<Record<string, unknown>> }).steps[0]).toMatchObject({
      ordinal: 1,
      title: "先列出验收要点",
      instruction: "先列出验收要点",
    });
    expect((screen.getByTestId("step-name-input") as HTMLInputElement).value).toBe("先列出验收要点");
    // The draft-only function must never pretend to have an online v1.
    // (Scope to the workshop: the catalogue list legitimately shows other functions' versions.)
    expect(within(screen.getByTestId("revision-workshop")).queryByText(/线上 v1/)).toBeNull();
    expect((screen.getByTestId("version-online") as HTMLButtonElement).disabled).toBe(true);

    // Back to detail and import a Markdown function.
    fireEvent.click(screen.getByTestId("back-to-detail"));
    await screen.findByTestId("lens-detail-view");
    fireEvent.click(screen.getByTestId("import-function-btn"));
    await screen.findByTestId("import-panel");
    fireEvent.change(screen.getByTestId("import-raw-input"), { target: { value: "# 导入的复盘梳理职能\n\n把复盘要点列出来。" } });
    fireEvent.click(screen.getByTestId("import-submit-btn"));
    await waitFor(() => expect(screen.getByTestId("import-notice").textContent).toContain("导入的复盘梳理职能"));
    const imports = callsOf(state, "POST", "/functions/import", true);
    expect(imports).toHaveLength(1);
    expect(imports[0]!.body).toMatchObject({ raw: "# 导入的复盘梳理职能\n\n把复盘要点列出来。", publish: false });
    // The imported function is a draft, so it is NOT mounted automatically: it shows
    // up as a mount candidate in the partner detail's「挂载职能」picker.
    fireEvent.click(screen.getByTestId("mount-open-btn"));
    const importedId = Object.keys(state.details).find((id) => state.details[id]!.name === "导入的复盘梳理职能")!;
    await waitFor(() => expect(screen.getByTestId("mount-candidate-" + importedId)).toBeTruthy());
    expect((screen.getByTestId("mount-btn-" + importedId) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId("mount-hint-" + importedId).textContent).toContain("正式发布后才能挂载");
  });

  it("17. 发布 400 ADMISSION_GATE_FAILED：原样展示后端错误码与 message，提示不虚构具体门名，不更新线上", async () => {
    const message = "未通过发布检查：用例回放、历史回归未通过";
    const { state, install } = createMockServer();
    state.publishFail = { status: 400, code: "ADMISSION_GATE_FAILED", message };
    install();
    render(<LivePartnersPage onOpenSheHome={noop} />);
    await openDesignerRevision();
    fireEvent.click(screen.getByTestId("submit-publish-btn"));
    await screen.findByTestId("publish-gate");
    fireEvent.click(screen.getByTestId("gate-approve"));
    const errorBox = await screen.findByTestId("publish-error");
    expect(errorBox.textContent).toContain("ADMISSION_GATE_FAILED");
    expect(errorBox.textContent).toContain(message);
    const hint = screen.getByTestId("publish-error-hint");
    expect(hint.textContent).toContain("发布门槛未通过，详情见上方后端说明");
    // Never invents backend gate details that were not returned.
    expect(errorBox.textContent).not.toContain("正例通过率门未过");
    expect(screen.getByTestId("publish-gate")).toBeTruthy();
    expect(screen.queryByText(/已发布 v4/)).toBeNull();
    expect(state.details["fn-design"]!.currentRevisionId).toBe("rev-design-3");
    expect(screen.getByTestId("version-online").textContent).toContain("线上 v3");
  });

  it("18. AI 起草任务停放/失败：展示真实 parkReason，禁用刷新采纳按钮，不生成假提案也不发布", async () => {
    const { state, install } = createMockServer();
    state.aiTaskStatus = "parked";
    state.aiParkReason = "invalid_function_draft_output";
    install();
    render(<LivePartnersPage onOpenSheHome={noop} />);
    await openDesignerRevision();
    fireEvent.click(screen.getByTestId("ai-draft-btn"));
    await screen.findByTestId("draft-tools-dialog");
    fireEvent.change(screen.getByTestId("ai-why-input"), { target: { value: "试试起草" } });
    fireEvent.click(screen.getByTestId("ai-start-btn"));
    const failed = await screen.findByTestId("ai-task-failed");
    expect(failed.textContent).toContain("invalid_function_draft_output");
    expect(screen.getByTestId("ai-proposal-card").textContent).toContain("已停放");
    expect((screen.getByTestId("ai-adopt-btn") as HTMLButtonElement).disabled).toBe(true);
    expect(callsOf(state, "POST", "/functions/fn-design/draft-ai", true)).toHaveLength(1);
    expect(state.calls.filter((call) => call.path.endsWith("/publish"))).toHaveLength(0);
  });
});
