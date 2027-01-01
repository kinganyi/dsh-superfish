// @vitest-environment jsdom
/**
 * S1 「现场」纯函数模型单测（`tests/soul-s1-field-model.test.ts`）。
 * 锁定诚实语义：四个原名镜头签、验收版本判定、锚点范围夹紧、回执措辞（queued ≠ 已送达）、
 * 进度只从真实数据推导、每空间上次访问 key 读写容错。
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  FIELD_SCENE_TABS,
  acceptedVersionIdOf,
  anchorText,
  artifactKey,
  askReceiptLabel,
  buildAskReceiptLines,
  clampRectAnchor,
  clampTextAnchor,
  clampTimeAnchor,
  defaultOutcomeId,
  defaultVersionId,
  deriveGoalTitle,
  deriveSpaceProgress,
  enrichProgressWithClassicRaw,
  splitKeyResults,
  isVersionAccepted,
  outcomeStatusLabel,
  readLastSpaceKey,
  resolveSelectedVersionId,
  roleKeyLabel,
  versionChipLabel,
  writeLastSpaceKey,
} from "../src/client/field/fieldModel.ts";

function outcome(over: Record<string, any> = {}): any {
  return {
    id: "o1", projectId: "p", name: "成果", spec: "", status: "review", teamSessionUids: [],
    versions: [
      { id: "d1", groupId: "g1", versionLabel: "V1", kind: "image", title: "一", uri: "", summary: "", bySessionUid: null, byHostSessionId: null, byBotName: null, createdAt: "2026-12-29T00:00:00.000Z" },
      { id: "d2", groupId: "g2", versionLabel: "V2", kind: "image", title: "二", uri: "", summary: "", bySessionUid: null, byHostSessionId: null, byBotName: null, createdAt: "2026-12-30T00:00:00.000Z" },
    ],
    events: [], deliveryCount: 2, nudgeCount: 0, maxNudgeRounds: 2, blockReason: null, progressNote: null, updatedAt: "2026-12-30T00:00:00.000Z",
    ...over,
  };
}

afterEach(() => {
  window.sessionStorage.clear();
});

describe("S1 fieldModel · 镜头签与状态文案", () => {
  it("四个原名镜头签一字不差", () => {
    expect(FIELD_SCENE_TABS.map((t) => `${t.id}:${t.label}`)).toEqual([
      "active:正在推进",
      "works:全部作品",
      "files:项目资料",
      "settings:项目设置",
    ]);
  });

  it("成果状态与岗位文案使用大白话", () => {
    expect(outcomeStatusLabel("review")).toBe("待你审片");
    expect(outcomeStatusLabel("done")).toBe("已收下");
    expect(roleKeyLabel("pm")).toBe("项目经理");
    expect(roleKeyLabel("leader")).toBe("负责人");
    expect(roleKeyLabel("worker")).toBe("执行成员");
  });
});

describe("S1 fieldModel · 验收与默认版本", () => {
  it("acceptedVersionIdOf 取真实 accept 事件的 deliveryId；否则参考 W3 目录", () => {
    const withAccept = outcome({
      status: "done",
      events: [{ id: "e1", kind: "accept", deliveryId: "d1", text: "", createdAt: "" }],
    });
    expect(acceptedVersionIdOf(withAccept, null)).toBe("d1");
    expect(acceptedVersionIdOf(outcome(), { acceptedVersionId: "d2" })).toBe("d2");
    expect(acceptedVersionIdOf(outcome(), null)).toBeNull();
  });

  it("默认版本：优先已收下版本，否则最新一版；显式选择仍有效时才生效", () => {
    const o = outcome();
    expect(defaultVersionId(o, null)).toBe("d2");
    const accepted = outcome({ status: "done", events: [{ id: "e", kind: "accept", deliveryId: "d1", text: "", createdAt: "" }] });
    expect(defaultVersionId(accepted, null)).toBe("d1");
    expect(resolveSelectedVersionId(o, "d1", null)).toBe("d1");
    expect(resolveSelectedVersionId(o, "missing", null)).toBe("d2");
  });

  it("isVersionAccepted 只在状态为 done 且版本匹配时成立", () => {
    const accepted = outcome({ status: "done", events: [{ id: "e", kind: "accept", deliveryId: "d1", text: "", createdAt: "" }] });
    expect(isVersionAccepted(accepted, "d1", null)).toBe(true);
    expect(isVersionAccepted(accepted, "d2", null)).toBe(false);
    expect(isVersionAccepted(outcome({ events: accepted.events }), "d1", null)).toBe(false);
  });

  it("默认焦点成果：优先待你审片，否则第一条真实记录", () => {
    const rows = [outcome({ id: "a", status: "pending" }), outcome({ id: "b", status: "review" })];
    expect(defaultOutcomeId(rows)).toBe("b");
    expect(defaultOutcomeId([outcome({ id: "a", status: "pending" })])).toBe("a");
    expect(defaultOutcomeId([])).toBeNull();
  });
});

describe("S1 fieldModel · 批注锚点夹紧（K-03 边界）", () => {
  it("rect 始终 0..1 且 x+w<=1、y+h<=1、w/h>0", () => {
    const cases = [
      { x: 0.3334, y: 0.2, w: 0.6667, h: 0.9 },
      { x: 0.5, y: -0.2, w: 0.9, h: 0.1 },
      { x: 1, y: 1, w: 0.5, h: 0.5 },
      { x: -3, y: 2, w: -1, h: 0 },
      { x: Number.NaN, y: 0.1, w: 0.2, h: 0.2 },
    ];
    for (const c of cases) {
      const a = clampRectAnchor(c);
      expect(a.kind).toBe("rect");
      expect(a.x).toBeGreaterThanOrEqual(0);
      expect(a.y).toBeGreaterThanOrEqual(0);
      expect(a.w).toBeGreaterThan(0);
      expect(a.h).toBeGreaterThan(0);
      expect(a.x + a.w).toBeLessThanOrEqual(1);
      expect(a.y + a.h).toBeLessThanOrEqual(1);
      expect(Math.round((a.x + a.w) * 10000) / 10000).toBeLessThanOrEqual(1);
    }
    const edge = clampRectAnchor({ x: 0.3334, y: 0.3334, w: 0.6667, h: 0.6667 });
    expect(edge.x + edge.w).toBeLessThanOrEqual(1);
    expect(edge.y + edge.h).toBeLessThanOrEqual(1);
  });

  it("time 保留两位小数并夹在片长内；text 夹在快照长度内", () => {
    expect(clampTimeAnchor(12.345, 30)).toEqual({ kind: "time", seconds: 12.34 });
    expect(clampTimeAnchor(31.2, 30).seconds).toBe(30);
    expect(clampTimeAnchor(-4, 30).seconds).toBe(0);
    expect(clampTimeAnchor(8.126, null).seconds).toBe(8.12);
    expect(clampTextAnchor(-5, 9999, 100)).toEqual({ kind: "text", start: 0, end: 100 });
    expect(clampTextAnchor(80, 20, 100)).toEqual({ kind: "text", start: 80, end: 80 });
    expect(anchorText({ kind: "rect", x: 0.1, y: 0.2, w: 0.3, h: 0.4 })).toContain("画面框选");
    expect(anchorText({ kind: "time", seconds: 5 })).toContain("00:05");
  });
});

describe("S1 fieldModel · 投递回执措辞（queued 绝非已送达）", () => {
  it("状态文案：running 才写已送达；queued 写队列等待；failed 写未投递", () => {
    expect(askReceiptLabel("running")).toBe("已送达，伙伴正在处理");
    expect(askReceiptLabel("queued_unconfirmed")).toBe("已进入投递队列，等待会话确认接手");
    expect(askReceiptLabel("queued")).toBe("已进入投递队列，等待会话确认接手");
    expect(askReceiptLabel("failed")).toBe("未投递成功");
    expect(askReceiptLabel("queued")).not.toContain("已送达");
  });

  it("buildAskReceiptLines 映射会话标签与真实状态", () => {
    const sessions: any[] = [
      { sessionUid: "s1", botName: "视觉伙伴", name: "画面组" },
      { sessionUid: "s2", botName: null, name: "统筹间" },
    ];
    const receipt: any = {
      requestedCount: 2, confirmedRunningCount: 1, queuedUnconfirmedCount: 1, failedCount: 0,
      perSession: [
        { sessionUid: "s1", status: "running", message: "已开始处理" },
        { sessionUid: "s2", status: "queued_unconfirmed", message: "已入队" },
        { sessionUid: "s3", status: "failed", message: "会话离线" },
      ],
      honestSummary: "1 个在处理，1 个等待接手",
    };
    const lines = buildAskReceiptLines(receipt, sessions);
    expect(lines).toHaveLength(3);
    expect(lines[0]).toEqual({ sessionLabel: "视觉伙伴 · 画面组", status: "running", statusLabel: "已送达，伙伴正在处理", message: "已开始处理" });
    expect(lines[1].status).toBe("queued_unconfirmed");
    expect(lines[1].statusLabel).not.toContain("已送达");
    expect(lines[2].status).toBe("failed");
    expect(lines[2].statusLabel).toBe("未投递成功");
  });
});

describe("S1 fieldModel · 进度只从真实数据推导", () => {
  it("优先经典真实进度；否则关键成果达成比；否则成果定稿比；无数据返回 null（不画假 60%）", () => {
    const base: any = { id: "p", key: "k", name: "现场", archived: false, outcomeCounts: { pending: 0, running: 0, review: 0, blocked: 0, done: 0 }, sessionCount: 0, updatedAt: null, classicStatus: "active" };
    const withClassic = { ...base, progress: { state: "in_progress", label: "进行中", fraction: 0.5, totalLeaves: 4, doneLeaves: 2 } };
    const classic = deriveSpaceProgress(withClassic, [], []);
    expect(classic).toMatchObject({ pct: 50, label: "2/4 项", source: "classic" });
    // 主口径（加权）与副口径（完成叶子）分开标注，且绝不出现被禁用的旧岗位称谓。
    expect(classic!.mainLabel).toContain("加权");
    expect(classic!.mainLabel).toContain("50%");
    expect(classic!.detail).toContain("2/4 项");
    expect(classic!.summary).not.toContain("工作线");
    const krs: any[] = [{ lifecycle: "achieved" }, { lifecycle: "active" }, { lifecycle: "achieved" }, { lifecycle: "active" }];
    expect(deriveSpaceProgress({ ...base, progress: null }, [], krs)).toMatchObject({ pct: 50, label: "2/4 项", source: "keyResults" });
    const outcomes = [outcome({ status: "done" }), outcome({ status: "review" }), outcome({ status: "done" }), outcome({ status: "pending" })];
    expect(deriveSpaceProgress({ ...base, progress: null }, outcomes, [])).toMatchObject({ pct: 50, label: "2/4 件", source: "outcomes" });
    expect(deriveSpaceProgress({ ...base, progress: null }, [], [])).toBeNull();
    expect(deriveSpaceProgress(null, [], [])).toBeNull();
  });

  it("fallback 关键成果只算当前：retired / legacy_unreviewed 绝不进分母；全退役且无成果时返回 null", () => {
    const base: any = { id: "p", key: "k", name: "现场", archived: false, outcomeCounts: { pending: 0, running: 0, review: 0, blocked: 0, done: 0 }, sessionCount: 0, updatedAt: null, classicStatus: "active", progress: null };
    const allRetired: any[] = [{ lifecycle: "retired" }, { lifecycle: "retired" }, { lifecycle: "retired" }, { lifecycle: "retired" }, { lifecycle: "retired" }];
    expect(deriveSpaceProgress(base, [], allRetired)).toBeNull();
    const mixed: any[] = [
      { lifecycle: "achieved" }, { lifecycle: "active" }, { lifecycle: "pending_acceptance" },
      { lifecycle: "retired" }, { lifecycle: "retired" }, { lifecycle: "legacy_unreviewed" },
    ];
    const buckets = splitKeyResults(mixed);
    expect(buckets.current).toHaveLength(3);
    expect(buckets.retired).toHaveLength(2);
    expect(buckets.legacy).toHaveLength(1);
    const progress = deriveSpaceProgress(base, [], mixed)!;
    expect(progress.source).toBe("keyResults");
    expect(progress.pct).toBe(33);
    expect(progress.label).toBe("1/3 项");
    expect(progress.mainLabel).toContain("当前关键成果达成");
    expect(progress.mainLabel).not.toContain("1/6");
    // 变异：把一条 retired 改为 active → 当前分母 +1（达成 1/4 = 25%），证明不是写死文案。
    const mutated = mixed.map((kr, index) => (index === 3 ? { lifecycle: "active" } : kr));
    expect(deriveSpaceProgress(base, [], mutated)).toMatchObject({ pct: 25, label: "1/4 项", source: "keyResults" });
  });

  it("目标标题只取目标文档首个非空行（去 Markdown 标记）；无目标时取项目名；永不取 KR 标题", () => {
    const detail = { goalContent: "\n## **SuperFish 项目总目标说明**\n正文第二行" };
    expect(deriveGoalTitle(detail, "SuperFish 自进化")).toBe("SuperFish 项目总目标说明");
    expect(deriveGoalTitle({ goalContent: "" }, "晨光短片")).toBe("晨光短片");
    expect(deriveGoalTitle(null, "")).toBe("项目总进度");
    expect(deriveGoalTitle({ goalContent: "   \n  " }, "夜航海报")).toBe("夜航海报");
  });
});

describe("S1 fieldModel · 杂项", () => {
  it("版本签使用真实 versionLabel；缺省时回退 V 序号", () => {
    const v: any = { versionLabel: "V2" };
    expect(versionChipLabel(v, 0)).toBe("V2");
    expect(versionChipLabel({ ...v, versionLabel: "第 3 版" }, 0)).toBe("第 3 版");
    expect(versionChipLabel({ ...v, versionLabel: "" }, 4)).toBe("V5");
    expect(artifactKey("p1", "d1")).toBe("p1:d1");
  });

  it("上次空间 key 读写容错（sessionStorage 不可用时返回 null 不抛错）", () => {
    expect(readLastSpaceKey()).toBeNull();
    writeLastSpaceKey("p-a");
    expect(readLastSpaceKey()).toBe("p-a");
    expect(window.sessionStorage.getItem("sf.field.lastSpaceKey")).toBe("p-a");
  });
});

describe("S1 fieldModel · startedFraction 主口径 / null / undefined 回退 / unstartedCount 单列", () => {
  const baseProject = (progress: Record<string, unknown> | null): any => ({
    id: "p", key: "k", name: "现场", archived: false,
    outcomeCounts: { pending: 0, running: 0, review: 0, blocked: 0, done: 0 },
    sessionCount: 0, updatedAt: null, classicStatus: "active", progress,
  });

  it("startedFraction 为主口径（round 百分比、标签已启动工作线加权），未启动单列、叶子副口径附注且不篡改 fraction 旧字段", () => {
    const progress = {
      state: "in_progress", label: "进行中", fraction: 0.4, totalLeaves: 10, doneLeaves: 4,
      startedFraction: 0.75, unstartedCount: 2,
    };
    const snapshot = JSON.parse(JSON.stringify(progress));
    const sp = deriveSpaceProgress(baseProject(progress), [], [])!;
    expect(sp).toBeTruthy();
    expect(sp.source).toBe("classic");
    expect(sp.pct).toBe(75);
    expect(sp.mainLabel).toContain("已启动工作线加权");
    expect(sp.mainLabel).toContain("75%");
    expect(sp.mainLabel).not.toContain("40%");
    expect(sp.label).toBe("4/10 项");
    expect(sp.summary).toContain("已启动工作线加权 75%");
    expect(sp.summary).toContain("完成叶子 4/10 项");
    // 未启动线单列（独立字段），不塞进主口径或主摘要，也不计入主分母。
    expect(sp.unstartedLabel).toBe("未启动 2 条");
    expect(sp.mainLabel).not.toContain("未启动 2 条");
    expect(sp.summary).not.toContain("未启动 2 条");
    expect(sp.detail).toContain("副口径");
    expect(sp.detail).toContain("4/10 项");
    expect(sp.detail).toContain("不计入主分母");
    // startedFraction 不覆盖 fraction 旧字段、不改动输入对象。
    expect(progress.fraction).toBe(0.4);
    expect(progress.label).toBe("进行中");
    expect(progress).toEqual(snapshot);

    expect(deriveSpaceProgress(baseProject({ ...progress, startedFraction: 0.826 }), [], [])!.pct).toBe(83);
    expect(deriveSpaceProgress(baseProject({ ...progress, startedFraction: 1.4 }), [], [])!.pct).toBe(100);
    expect(deriveSpaceProgress(baseProject({ ...progress, startedFraction: -0.3 }), [], [])!.pct).toBe(0);

    // unstartedCount=0 时隐藏标签（旧断言锁死「未启动 0 条」）；主口径仍如实显示 75%。
    const zeroUnstarted = deriveSpaceProgress(baseProject({ ...progress, unstartedCount: 0 }), [], [])!;
    expect(zeroUnstarted.pct).toBe(75);
    expect(zeroUnstarted.unstartedLabel).toBeUndefined();
    expect(zeroUnstarted.summary).not.toContain("未启动");
    // 只有确实存在未启动线才单列 N 条。
    expect(deriveSpaceProgress(baseProject({ ...progress, unstartedCount: 3 }), [], [])!.unstartedLabel).toBe("未启动 3 条");
  });

  it("startedFraction 为 null 时如实显示尚未启动（即使 fraction 非空也不回退伪造百分比）", () => {
    const zeroLeaf = baseProject({
      state: "not_started", label: "— 尚未启动", fraction: null, totalLeaves: 0, doneLeaves: 0,
      startedFraction: null, unstartedCount: 3,
    });
    const sp = deriveSpaceProgress(zeroLeaf, [], [{ lifecycle: "achieved" } as any])!;
    expect(sp).toBeTruthy();
    expect(sp.source).toBe("classic");
    expect(sp.pct).toBeNull();
    expect(sp.mainLabel).toContain("尚未启动");
    expect(sp.summary).toContain("尚未启动");
    expect(sp.mainLabel).not.toContain("0%");
    expect(sp.summary).not.toContain("0%");
    expect(sp.detail).not.toContain("0%");
    expect(sp.unstartedLabel).toBe("未启动 3 条");

    const withFraction = baseProject({
      state: "in_progress", label: "60%", fraction: 0.6, totalLeaves: 10, doneLeaves: 6,
      startedFraction: null, unstartedCount: 1,
    });
    const sp2 = deriveSpaceProgress(withFraction, [], [])!;
    expect(sp2.pct).toBeNull();
    expect(sp2.mainLabel).toContain("尚未启动");
    expect(sp2.summary).not.toContain("60%");
    expect(sp2.summary).not.toContain("0%");
  });

  it("旧后端无 startedFraction（键不存在或值为 undefined）回退原 fraction 加权并在 detail 标注含未启动线", () => {
    for (const extra of [{}, { startedFraction: undefined }]) {
      const p = { state: "in_progress", label: "进行中", fraction: 0.42, totalLeaves: 20, doneLeaves: 9, ...extra };
      const sp = deriveSpaceProgress(baseProject(p), [], [])!;
      expect(sp.source).toBe("classic");
      expect(sp.pct).toBe(42);
      expect(sp.mainLabel).toBe("加权进度 42%");
      expect(sp.summary).toContain("加权进度 42%");
      expect(sp.summary).not.toContain("已启动工作线加权");
      expect(sp.detail).toContain("含未启动线");
      expect(sp.detail).toContain("9/20 项");
      expect(sp.detail).toContain("仅作副口径");
      expect(sp.detail).not.toContain("工作线");
      expect(sp.summary).not.toContain("工作线");
      expect(sp.unstartedLabel).toBeUndefined();
    }
  });

  it("enrichProgressWithClassicRaw 补回被裁剪的 startedFraction/unstartedCount，尊重 props 已有值且不丢 null", () => {
    const baseLegacy: any = { state: "in_progress", label: "进行中", fraction: 0.4, totalLeaves: 10, doneLeaves: 4 };
    const rawStarted: any = { ...baseLegacy, startedFraction: 0.8, unstartedCount: 2 };
    expect(enrichProgressWithClassicRaw(baseLegacy, rawStarted)).toMatchObject({ startedFraction: 0.8, unstartedCount: 2 });
    const propsNull: any = { ...baseLegacy, startedFraction: null, unstartedCount: 1 };
    expect(enrichProgressWithClassicRaw(propsNull, rawStarted)).toBe(propsNull);
    const rawNull: any = { ...baseLegacy, startedFraction: null, unstartedCount: 5 };
    const mergedNull = enrichProgressWithClassicRaw(baseLegacy, rawNull)!;
    expect(mergedNull.startedFraction).toBeNull();
    expect(mergedNull.unstartedCount).toBe(5);
    const rawLegacy: any = { ...baseLegacy, fraction: 0.6 };
    expect(enrichProgressWithClassicRaw(baseLegacy, rawLegacy)).toBe(baseLegacy);
    expect(enrichProgressWithClassicRaw(null, rawLegacy)).toMatchObject({ fraction: 0.6 });
    expect(enrichProgressWithClassicRaw(baseLegacy, null)).toBe(baseLegacy);
  });
});
