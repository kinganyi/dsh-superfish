import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, expectTypeOf, it } from "vitest";
import {
  computeHonestProgress,
  computeWeightedStreamProgress,
  type HonestProgress,
} from "../src/domain/projects.ts";
import type { TimelineMeasure } from "../src/domain/timeline.ts";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import type { ProjectSummaryDto } from "../src/client/api.ts";
import { mergeProjects } from "../src/client/field/fieldApi.ts";
import { deriveSpaceProgress, enrichProgressWithClassicRaw } from "../src/client/field/fieldModel.ts";
import type { N1ProjectSummary } from "../src/shared/stage-n1-contracts.ts";

type StreamInput = Parameters<typeof computeWeightedStreamProgress>[0][number];
type TimelineItem = Parameters<typeof computeWeightedStreamProgress>[1][number];

function makeProgress(overrides: Partial<HonestProgress> = {}): HonestProgress {
  return {
    state: "in_progress",
    label: "50%（1/2）",
    fraction: 0.5,
    totalLeaves: 2,
    doneLeaves: 1,
    activeLeaves: 1,
    blockedLeaves: 0,
    ...overrides,
  };
}

function makeNotStarted(overrides: Partial<HonestProgress> = {}): HonestProgress {
  return {
    state: "not_started",
    label: "— 尚未启动",
    fraction: null,
    totalLeaves: 0,
    doneLeaves: 0,
    activeLeaves: 0,
    blockedLeaves: 0,
    ...overrides,
  };
}

function makeStream(
  progress: HonestProgress,
  progressWeight: number | null = 1,
  status: "active" | "archived" = "active",
): StreamInput {
  return { status, progressWeight, progress };
}

function makeMetrics(progress: number, totalLeaves: number, doneLeaves: number): TimelineMeasure {
  const slice = (leaves: number) => ({
    fraction: totalLeaves > 0 ? leaves / totalLeaves : 0,
    leaves,
    titles: [],
  });
  const activeLeaves = Math.max(0, totalLeaves - doneLeaves);
  return {
    progress,
    status: doneLeaves === totalLeaves && totalLeaves > 0 ? "done" : progress > 0 ? "active" : "pending",
    totalLeaves,
    parts: {
      done: slice(doneLeaves),
      active: slice(activeLeaves),
      pending: slice(0),
      blocked: slice(0),
    },
  };
}

function makeTimeline(progress: number, totalLeaves: number, doneLeaves: number): TimelineItem {
  return { metrics: makeMetrics(progress, totalLeaves, doneLeaves) };
}

function legacyFields(p: HonestProgress) {
  return {
    state: p.state,
    label: p.label,
    fraction: p.fraction,
    totalLeaves: p.totalLeaves,
    doneLeaves: p.doneLeaves,
    activeLeaves: p.activeLeaves,
    blockedLeaves: p.blockedLeaves,
  };
}

describe("IN-2026-12-31-026 startedFraction / unstartedCount", () => {
  it("keeps original all-active fraction ~60% unchanged while startedFraction weights only started streams", () => {
    const streams = [
      makeStream(makeNotStarted(), 6),
      makeStream(makeNotStarted(), 6),
      makeStream(makeProgress({ fraction: 0.75, label: "75%（15/20）", totalLeaves: 20, doneLeaves: 15, activeLeaves: 5 }), 24),
      makeStream(makeProgress({ fraction: 0.9, label: "90%（9/10）", totalLeaves: 10, doneLeaves: 9, activeLeaves: 1 }), 12),
    ];

    const result = computeWeightedStreamProgress(streams, []);

    // Original all-active weighting: (6*0 + 6*0 + 24*0.75 + 12*0.9) / 48 = 0.6
    expect(result.fraction).toBeCloseTo(0.6, 12);
    expect(result.label).toBe("60%（24/30）");
    expect(result.state).toBe("in_progress");
    expect(result.totalLeaves).toBe(30);
    expect(result.doneLeaves).toBe(24);
    expect(result.activeLeaves).toBe(6);
    expect(result.blockedLeaves).toBe(0);

    // Started-only weighting: (24*0.75 + 12*0.9) / 36 = 0.8 (not unweighted mean 0.825, not 0.6)
    expect(result.startedFraction).toBeCloseTo(0.8, 12);
    expect(result.unstartedCount).toBe(2);
    expect(result.startedFraction).not.toBe(result.fraction);
    expect(Math.abs((result.startedFraction ?? 0) - (0.75 + 0.9) / 2)).toBeGreaterThan(0.01);

    // Cross-check against an independent reference implementation of legacy fields.
    const legacyRef: HonestProgress = {
      state: "in_progress",
      label: "60%（24/30）",
      fraction: 0.6,
      totalLeaves: 30,
      doneLeaves: 24,
      activeLeaves: 6,
      blockedLeaves: 0,
    };
    expect(legacyFields(result)).toEqual(legacyFields(legacyRef));
  });

  it("matches exact legacy snapshots on both in_progress and done branches with binary-exact fractions", () => {
    const inProgressResult = computeWeightedStreamProgress(
      [
        makeStream(makeNotStarted(), 2),
        makeStream(
          makeProgress({ fraction: 0.25, label: "25%（2/8）", totalLeaves: 8, doneLeaves: 2, activeLeaves: 4, blockedLeaves: 2 }),
          1,
        ),
        makeStream(
          makeProgress({ fraction: 0.75, label: "75%（6/8）", totalLeaves: 8, doneLeaves: 6, activeLeaves: 2, blockedLeaves: 0 }),
          1,
        ),
      ],
      [],
    );
    expect(inProgressResult).toStrictEqual({
      state: "in_progress",
      label: "25%（8/16）",
      fraction: 0.25,
      totalLeaves: 16,
      doneLeaves: 8,
      activeLeaves: 6,
      blockedLeaves: 2,
      startedFraction: 0.5,
      unstartedCount: 1,
    });

    const doneResult = computeWeightedStreamProgress(
      [
        makeStream(makeProgress({ state: "done", fraction: 1, label: "100%（4/4）", totalLeaves: 4, doneLeaves: 4, activeLeaves: 0 }), 1),
        makeStream(makeProgress({ state: "done", fraction: 1, label: "100%（4/4）", totalLeaves: 4, doneLeaves: 4, activeLeaves: 0 }), 3),
        makeStream(makeNotStarted(), 99, "archived"),
      ],
      [],
    );
    expect(doneResult).toStrictEqual({
      state: "done",
      label: "100%（8/8）",
      fraction: 1,
      totalLeaves: 8,
      doneLeaves: 8,
      activeLeaves: 0,
      blockedLeaves: 0,
      startedFraction: 1,
      unstartedCount: 0,
    });
  });

  it("keeps legacy HonestProgress construction type-compatible and never mutates input progress objects", () => {
    const legacyProgress: HonestProgress = {
      state: "in_progress",
      label: "50%（4/8）",
      fraction: 0.5,
      totalLeaves: 8,
      doneLeaves: 4,
      activeLeaves: 3,
      blockedLeaves: 1,
    };
    expectTypeOf<HonestProgress["startedFraction"]>().toEqualTypeOf<number | null | undefined>();
    expectTypeOf<HonestProgress["unstartedCount"]>().toEqualTypeOf<number | undefined>();

    const frozenProgress = Object.freeze(legacyProgress);
    const result = computeWeightedStreamProgress([Object.freeze(makeStream(frozenProgress, 1))], []);
    expect("startedFraction" in frozenProgress).toBe(false);
    expect("unstartedCount" in frozenProgress).toBe(false);
    expect(result.startedFraction).toBe(0.5);
    expect(result.unstartedCount).toBe(0);
  });

  it("treats null / zero / negative progressWeight as weight 1 on both legacy and started-only weighting", () => {
    const result = computeWeightedStreamProgress(
      [
        makeStream(makeProgress({ fraction: 0.25, totalLeaves: 4, doneLeaves: 1, activeLeaves: 3 }), null),
        makeStream(makeProgress({ fraction: 0.75, totalLeaves: 4, doneLeaves: 3, activeLeaves: 1 }), 0),
        makeStream(makeProgress({ fraction: 0.5, totalLeaves: 4, doneLeaves: 2, activeLeaves: 2 }), -5),
        makeStream(makeNotStarted(), null),
      ],
      [],
    );
    // Started weights all default to 1 -> (0.25 + 0.75 + 0.5) / 3 = 0.5.
    // Legacy weights include unstarted default 1 -> 1.5 / 4 = 0.375.
    expect(result).toStrictEqual({
      state: "in_progress",
      label: "38%（6/12）",
      fraction: 0.375,
      totalLeaves: 12,
      doneLeaves: 6,
      activeLeaves: 6,
      blockedLeaves: 0,
      startedFraction: 0.5,
      unstartedCount: 1,
    });
  });

  it("excludes archived streams from unstartedCount, startedFraction and legacy active weighting", () => {
    const result = computeWeightedStreamProgress(
      [
        makeStream(makeProgress({ fraction: 0.5, totalLeaves: 4, doneLeaves: 2, activeLeaves: 2 }), 1),
        makeStream(makeNotStarted(), 1),
        makeStream(makeNotStarted(), 100, "archived"),
        makeStream(makeProgress({ state: "in_progress", fraction: null, label: "— 尚未启动", totalLeaves: 5, doneLeaves: 1 }), 50, "archived"),
        makeStream(makeProgress({ state: "done", fraction: 1, totalLeaves: 100, doneLeaves: 100, activeLeaves: 0 }), 100, "archived"),
      ],
      [],
    );
    expect(result.unstartedCount).toBe(1);
    expect(result.startedFraction).toBe(0.5);
    expect(legacyFields(result)).toStrictEqual({
      state: "in_progress",
      label: "25%（2/4）",
      fraction: 0.25,
      totalLeaves: 4,
      doneLeaves: 2,
      activeLeaves: 2,
      blockedLeaves: 0,
    });
  });

  it("counts active streams with fraction===null OR state==='not_started' as unstarted", () => {
    const result = computeWeightedStreamProgress(
      [
        makeStream(makeProgress({ state: "in_progress", fraction: null, label: "— 尚未启动", totalLeaves: 2, doneLeaves: 0, activeLeaves: 2 }), 1),
        makeStream(makeNotStarted(), 1),
        makeStream(makeProgress({ fraction: 0.4, label: "40%（2/5）", totalLeaves: 5, doneLeaves: 2, activeLeaves: 3 }), 2),
      ],
      [],
    );
    expect(result.unstartedCount).toBe(2);
    expect(result.startedFraction).toBeCloseTo(0.4, 12);
    expect(result.fraction).toBeCloseTo(0.2, 12);
    expect(result.totalLeaves).toBe(7);
    expect(result.doneLeaves).toBe(2);
  });

  it("returns startedFraction=null (never fake 0%) and honest unstartedCount when all active streams are unstarted and no fallback", () => {
    const result = computeWeightedStreamProgress(
      [
        makeStream(makeNotStarted(), 5),
        makeStream(makeNotStarted(), 5),
        makeStream(makeNotStarted(), 50, "archived"),
      ],
      [],
    );
    expect(result).toStrictEqual({
      state: "not_started",
      label: "— 尚未启动",
      fraction: null,
      totalLeaves: 0,
      doneLeaves: 0,
      activeLeaves: 0,
      blockedLeaves: 0,
      startedFraction: null,
      unstartedCount: 2,
    });
    expect(result.startedFraction).not.toBe(0);
    expect(result.fraction).not.toBe(0);
  });

  it("keeps fallback fraction intact, startedFraction=null and real unstartedCount when all unstarted but fallbackTimelines exist", () => {
    const fallback = [makeTimeline(0.5, 4, 2)];
    const fallbackOnly = computeHonestProgress(fallback);
    const result = computeWeightedStreamProgress(
      [
        makeStream(makeNotStarted(), 8),
        makeStream(makeNotStarted(), 8),
        makeStream(makeNotStarted(), 20, "archived"),
      ],
      fallback,
    );
    expect(legacyFields(result)).toStrictEqual(legacyFields(fallbackOnly));
    expect(result.fraction).toBe(0.5);
    expect(result.label).toBe("50%（2/4）");
    expect(result.startedFraction).toBeNull();
    expect(result.unstartedCount).toBe(2);
  });

  it("returns startedFraction=null on totalLeaves===0 fallback and on empty streams, preserving unstartedCount", () => {
    const fallback = [makeTimeline(0.75, 4, 3)];
    const fallbackOnly = computeHonestProgress(fallback);

    const zeroLeafStarted = computeWeightedStreamProgress(
      [
        makeStream(makeProgress({ fraction: 0.5, totalLeaves: 0, doneLeaves: 0, activeLeaves: 0 }), 1),
        makeStream(makeNotStarted(), 1),
      ],
      fallback,
    );
    expect(legacyFields(zeroLeafStarted)).toStrictEqual(legacyFields(fallbackOnly));
    expect(zeroLeafStarted.startedFraction).toBeNull();
    expect(zeroLeafStarted.unstartedCount).toBe(1);

    const zeroLeafNoFallback = computeWeightedStreamProgress(
      [
        makeStream(makeProgress({ fraction: 0.5, totalLeaves: 0, doneLeaves: 0, activeLeaves: 0 }), 1),
        makeStream(makeNotStarted(), 1),
      ],
      [],
    );
    expect(zeroLeafNoFallback.fraction).toBeNull();
    expect(zeroLeafNoFallback.startedFraction).toBeNull();
    expect(zeroLeafNoFallback.unstartedCount).toBe(1);

    const emptyStreams = computeWeightedStreamProgress([], fallback);
    expect(legacyFields(emptyStreams)).toStrictEqual(legacyFields(fallbackOnly));
    expect(emptyStreams.startedFraction).toBeNull();
    expect(emptyStreams.unstartedCount).toBe(0);
  });

  it("clamps startedFraction into [0, 1]", () => {
    const above = computeWeightedStreamProgress(
      [makeStream(makeProgress({ fraction: 1.5, totalLeaves: 4, doneLeaves: 2, activeLeaves: 2 }), 2)],
      [],
    );
    expect(above.startedFraction).toBe(1);
    expect(above.fraction).toBe(1);

    const below = computeWeightedStreamProgress(
      [makeStream(makeProgress({ fraction: -0.25, totalLeaves: 4, doneLeaves: 0, activeLeaves: 4 }), 2)],
      [],
    );
    expect(below.startedFraction).toBe(0);
    expect(below.fraction).toBe(0);
  });

  it("passes startedFraction and unstartedCount through m1-projects-store listProjects without dropping fields", () => {
    const dir = mkdtempSync(join(tmpdir(), "m6x-started-progress-"));
    let storage: SqliteStorage | null = null;
    try {
      storage = SqliteStorage.open({ dataDir: dir, lock: false, memoryAccessRetention: false });
      const project = storage.createProject({ key: "m6x-prog-passthrough", name: "进度透传核验", type: "code" });
      const s1 = storage.createStream({ projectKey: project.key, name: "甲线", weight: 60, actorId: "owner" });
      const s2 = storage.createStream({ projectKey: project.key, name: "乙线", weight: 40, actorId: "owner" });
      expect(s1).not.toBeNull();
      expect(s2).not.toBeNull();

      const summary = storage.listProjects().find((p) => p.projectId === project.projectId);
      expect(summary).toBeDefined();
      expect(summary!.progress).toHaveProperty("startedFraction");
      expect(summary!.progress).toHaveProperty("unstartedCount");
      expect(summary!.progress.startedFraction).toBeNull();
      expect(summary!.progress.unstartedCount).toBe(2);
      expect(legacyFields(summary!.progress)).toStrictEqual({
        state: "not_started",
        label: "— 尚未启动",
        fraction: null,
        totalLeaves: 0,
        doneLeaves: 0,
        activeLeaves: 0,
        blockedLeaves: 0,
      });
    } finally {
      if (storage) storage.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});

const MERGE_NOW = "2026-12-31T15:30:00.000Z";

function makeN1Summary(id: string, overrides: Partial<N1ProjectSummary> = {}): N1ProjectSummary {
  return {
    id,
    key: `n1-${id}`,
    name: `现场 ${id}`,
    description: "",
    archived: false,
    updatedAt: MERGE_NOW,
    sessionCount: 2,
    outcomeCounts: { pending: 1, running: 1, review: 0, blocked: 0, done: 1 },
    ...overrides,
  };
}

function makeClassicSummary(
  projectId: string,
  progress: HonestProgress,
  overrides: Partial<ProjectSummaryDto> = {},
): ProjectSummaryDto {
  return {
    projectId,
    key: `classic-${projectId}`,
    name: `经典 ${projectId}`,
    type: "code",
    contentKind: null,
    status: "active",
    rootPath: null,
    roots: [],
    defaultBotId: null,
    defaultBotName: null,
    leaderQuestionIntercept: false,
    streamCount: 3,
    activeSessionCount: 1,
    docCount: 1,
    keyResultCount: 2,
    openHumanQuestions: 0,
    progress,
    updatedAt: MERGE_NOW,
    ...overrides,
  };
}

describe("mergeProjects startedFraction / unstartedCount 透传与旧后端回退", () => {
  it("有字段时原值透传 startedFraction 与 unstartedCount，旧字段不变，首帧主口径无需额外补拉即为 startedFraction", () => {
    const sourceProgress = Object.freeze({
      state: "in_progress" as const,
      label: "35%（7/20）",
      fraction: 0.35,
      totalLeaves: 20,
      doneLeaves: 7,
      activeLeaves: 11,
      blockedLeaves: 2,
      startedFraction: 0.82,
      unstartedCount: 3,
    });
    const classicRow = Object.freeze(makeClassicSummary("p1", sourceProgress));
    const n1Row = Object.freeze(makeN1Summary("p1"));

    const merged = mergeProjects([n1Row], [classicRow]);

    expect(merged).toHaveLength(1);
    expect(merged[0]!.progress).toStrictEqual({
      state: "in_progress",
      label: "35%（7/20）",
      fraction: 0.35,
      totalLeaves: 20,
      doneLeaves: 7,
      startedFraction: 0.82,
      unstartedCount: 3,
    });
    expectTypeOf(merged[0]!.progress!.startedFraction).toEqualTypeOf<number | null | undefined>();
    expectTypeOf(merged[0]!.progress!.unstartedCount).toEqualTypeOf<number | undefined>();

    // 其余合并字段行为不变。
    expect(merged[0]!.id).toBe("p1");
    expect(merged[0]!.key).toBe("classic-p1");
    expect(merged[0]!.classicStatus).toBe("active");
    expect(merged[0]!.outcomeCounts).toEqual(n1Row.outcomeCounts);

    // 首帧主口径直接消费 mergeProjects 输出（不经过 listClassicProjects 补回或 enrichProgressWithClassicRaw）。
    const firstFrame = deriveSpaceProgress(merged[0]!, [], []);
    expect(firstFrame).toMatchObject({
      pct: 82,
      source: "classic",
      mainLabel: "已启动工作线加权 82%",
      label: "7/20 项",
      unstartedLabel: "未启动 3 条",
    });
    expect(firstFrame!.summary).not.toContain("35%");

    // 后续兼容补回逻辑看到 props 已带 startedFraction 时不覆盖、不换引用。
    const laterRaw = { ...sourceProgress, startedFraction: 0.99 };
    expect(enrichProgressWithClassicRaw(merged[0]!.progress, laterRaw)).toBe(merged[0]!.progress);

    // 纯函数不篡改冻结输入。
    expect(sourceProgress.startedFraction).toBe(0.82);
    expect(sourceProgress.fraction).toBe(0.35);
  });

  it("startedFraction=0 与 unstartedCount=0 均在数据层按原值保留，但不把 0 条未启动展示成「未启动 0 条」", () => {
    const merged = mergeProjects(
      [makeN1Summary("p-zero")],
      [
        makeClassicSummary("p-zero", {
          state: "in_progress",
          label: "0%（0/8）",
          fraction: 0,
          totalLeaves: 8,
          doneLeaves: 0,
          activeLeaves: 8,
          blockedLeaves: 0,
          startedFraction: 0,
          unstartedCount: 0,
        }),
      ],
    );

    expect(merged[0]!.progress?.startedFraction).toBe(0);
    expect(merged[0]!.progress?.unstartedCount).toBe(0);
    expect(merged[0]!.progress?.fraction).toBe(0);
    expect(merged[0]!.progress).toStrictEqual({
      state: "in_progress",
      label: "0%（0/8）",
      fraction: 0,
      totalLeaves: 8,
      doneLeaves: 0,
      startedFraction: 0,
      unstartedCount: 0,
    });
    const zeroUnstarted = deriveSpaceProgress(merged[0]!, [], []);
    expect(zeroUnstarted).toMatchObject({
      pct: 0,
      mainLabel: "已启动工作线加权 0%",
    });
    // 0 条未启动不显示标签（旧断言锁死了「未启动 0 条」的错误文案）。
    expect(zeroUnstarted?.unstartedLabel).toBeUndefined();
    expect(zeroUnstarted?.summary).not.toContain("未启动");
    expect(zeroUnstarted?.detail).not.toContain("未启动 0 条");
  });

  it("startedFraction=null 原值保留 null（即使 fallback fraction 非空也不转 0、不回退 fraction），主口径如实尚未启动", () => {
    // fallbackTimelines 非空场景：fraction=0.5 但 startedFraction=null（projects.ts 真实组合）。
    const withFallback = mergeProjects(
      [makeN1Summary("p-null-fb")],
      [
        makeClassicSummary("p-null-fb", {
          state: "in_progress",
          label: "50%（2/4）",
          fraction: 0.5,
          totalLeaves: 4,
          doneLeaves: 2,
          activeLeaves: 2,
          blockedLeaves: 0,
          startedFraction: null,
          unstartedCount: 2,
        }),
      ],
    );
    expect(withFallback[0]!.progress?.startedFraction).toBeNull();
    expect(withFallback[0]!.progress?.startedFraction).not.toBe(0);
    expect(withFallback[0]!.progress?.fraction).toBe(0.5);
    expect(withFallback[0]!.progress?.doneLeaves).toBe(2);
    expect(withFallback[0]!.progress?.totalLeaves).toBe(4);
    expect(withFallback[0]!.progress?.unstartedCount).toBe(2);

    const fallbackSp = deriveSpaceProgress(withFallback[0]!, [], []);
    expect(fallbackSp?.pct).toBeNull();
    expect(fallbackSp?.mainLabel).toBe("已启动工作线加权：尚未启动");
    expect(fallbackSp?.unstartedLabel).toBe("未启动 2 条");
    expect(fallbackSp?.summary).not.toContain("0%");
    expect(fallbackSp?.summary).not.toContain("50%");

    // 全未启动无 fallback 场景：fraction=null、startedFraction=null、unstartedCount=0。
    const allUnstarted = mergeProjects(
      [makeN1Summary("p-null-none")],
      [
        makeClassicSummary("p-null-none", {
          state: "not_started",
          label: "— 尚未启动",
          fraction: null,
          totalLeaves: 0,
          doneLeaves: 0,
          activeLeaves: 0,
          blockedLeaves: 0,
          startedFraction: null,
          unstartedCount: 0,
        }),
      ],
    );
    expect(allUnstarted[0]!.progress).toStrictEqual({
      state: "not_started",
      label: "— 尚未启动",
      fraction: null,
      totalLeaves: 0,
      doneLeaves: 0,
      startedFraction: null,
      unstartedCount: 0,
    });
    expect(deriveSpaceProgress(allUnstarted[0]!, [], [])?.pct).toBeNull();
  });

  it("显式 startedFraction=undefined / unstartedCount=undefined 原值保留 undefined，绝不转成 null，主口径回退 legacy fraction", () => {
    const progress: HonestProgress = {
      state: "in_progress",
      label: "40%（4/10）",
      fraction: 0.4,
      totalLeaves: 10,
      doneLeaves: 4,
      activeLeaves: 6,
      blockedLeaves: 0,
      startedFraction: undefined,
      unstartedCount: undefined,
    };
    const merged = mergeProjects([makeN1Summary("p-undef")], [makeClassicSummary("p-undef", progress)]);

    expect(merged[0]!.progress?.startedFraction).toBeUndefined();
    expect(merged[0]!.progress?.startedFraction).not.toBeNull();
    expect(merged[0]!.progress?.unstartedCount).toBeUndefined();
    expect(merged[0]!.progress?.fraction).toBe(0.4);
    expect(merged[0]!.progress?.doneLeaves).toBe(4);
    expect(merged[0]!.progress?.totalLeaves).toBe(10);

    const sp = deriveSpaceProgress(merged[0]!, [], []);
    expect(sp).toMatchObject({
      pct: 40,
      mainLabel: "加权进度 40%",
    });
    expect(sp?.detail).toContain("含未启动线");
    expect(sp?.unstartedLabel).toBeUndefined();
  });

  it("旧后端 progress 无 startedFraction/unstartedCount 键时回退原 fraction 加权，且不伪造 startedFraction 值", () => {
    const legacyProgress: HonestProgress = {
      state: "in_progress",
      label: "40%（4/10）",
      fraction: 0.4,
      totalLeaves: 10,
      doneLeaves: 4,
      activeLeaves: 6,
      blockedLeaves: 0,
    };
    expect("startedFraction" in legacyProgress).toBe(false);
    expect("unstartedCount" in legacyProgress).toBe(false);

    const merged = mergeProjects([makeN1Summary("p-old")], [makeClassicSummary("p-old", legacyProgress)]);
    expect(merged[0]!.progress?.startedFraction).toBeUndefined();
    expect(merged[0]!.progress?.unstartedCount).toBeUndefined();
    expect(merged[0]!.progress).toMatchObject({
      state: "in_progress",
      label: "40%（4/10）",
      fraction: 0.4,
      totalLeaves: 10,
      doneLeaves: 4,
    });

    const sp = deriveSpaceProgress(merged[0]!, [], []);
    expect(sp?.pct).toBe(40);
    expect(sp?.mainLabel).toBe("加权进度 40%");
    expect(sp?.detail).toContain("含未启动线");
    expect(sp?.unstartedLabel).toBeUndefined();

    // 旧后端无 startedFraction 时，既有 enrichProgressWithClassicRaw 兼容补回仍可用（双保险不被破坏）。
    const rawWithStarted = { ...legacyProgress, startedFraction: 0.75, unstartedCount: 1 };
    const enriched = enrichProgressWithClassicRaw(merged[0]!.progress, rawWithStarted);
    expect(enriched?.startedFraction).toBe(0.75);
    expect(enriched?.unstartedCount).toBe(1);
  });

  it("旧字段 fraction 非有限值仍按原逻辑归一为 null，且不影响 startedFraction 透传；未匹配 classic 行时 progress 为 null", () => {
    const merged = mergeProjects(
      [makeN1Summary("p-nan"), makeN1Summary("p-missing")],
      [
        makeClassicSummary("p-nan", {
          state: "in_progress",
          label: "进行中",
          fraction: Number.NaN,
          totalLeaves: 12,
          doneLeaves: 5,
          activeLeaves: 7,
          blockedLeaves: 0,
          startedFraction: 0.7,
          unstartedCount: 1,
        }),
      ],
    );

    expect(merged[0]!.progress?.fraction).toBeNull();
    expect(merged[0]!.progress?.totalLeaves).toBe(12);
    expect(merged[0]!.progress?.doneLeaves).toBe(5);
    expect(merged[0]!.progress?.startedFraction).toBe(0.7);
    expect(merged[0]!.progress?.unstartedCount).toBe(1);

    expect(merged[1]!.progress).toBeNull();
    expect(merged[1]!.classicStatus).toBeNull();
    expect(merged[1]!.key).toBe("n1-p-missing");
    expect(deriveSpaceProgress(merged[1]!, [], [])).toBeNull();
  });
});
