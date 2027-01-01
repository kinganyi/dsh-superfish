// @vitest-environment jsdom
/**
 * m6x p2-field-progress-r7 regressions（真实组件 + 真实 SQLite 投影）:
 *  1) unstartedCount=0 不再显示「未启动 0 条」；只有确有未启动线才显示 N 条。
 *  2) FieldReviewLens 不再在挂载/updatedAt 变化时补拉 /projects；点开目标/关键成果抽屉才静默
 *     refreshSpace({silent:true}) 从真实 API 刷新，并展示快照更新时间。
 *  3) 正文进度条与抽屉读同一次 render 的同一 progress；后端更新后一次刷新两者同步到新快照。
 *  4) startedStreams=0 时回退叶子的分子/分母同取 fallback 时间线集合（真实 SQLite 聚合）。
 *  5) proposed KR 不在真实 SQL 投影/当前分桶/fallback 分母；owner 批准后才进入；
 *     即使异常投影混入 proposed 行，前端正向白名单也不让它们进分子分母。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { cleanup, configure, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { computeHonestProgress } from "../src/domain/projects.ts";
import type { TimelineMeasure } from "../src/domain/timeline.ts";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import {
  deriveSpaceProgress,
  formatDateTime,
  isCurrentKeyResult,
  splitKeyResults,
} from "../src/client/field/fieldModel.ts";
import { FieldReviewLens } from "../src/client/field/FieldReviewLens.tsx";
import { FieldSpacePage } from "../src/client/field/index.ts";
import { clearSuperfishCache } from "../src/client/cache.ts";
import { makeBackend, LAST_SPACE_KEY, type MockBackend } from "./soul-s1-mock-backend.ts";

configure({ asyncUtilTimeout: 8000 });

function reducedMotionMatchMedia(query: string): MediaQueryList {
  return {
    matches: /prefers-reduced-motion/i.test(query),
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  } as unknown as MediaQueryList;
}

beforeEach(() => {
  clearSuperfishCache();
  window.sessionStorage.clear();
  vi.stubGlobal("matchMedia", reducedMotionMatchMedia);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  clearSuperfishCache();
  window.sessionStorage.clear();
});

function makeProgress(over: Record<string, unknown> = {}): any {
  return {
    state: "in_progress",
    label: "进行中",
    fraction: 0.5,
    totalLeaves: 4,
    doneLeaves: 2,
    startedFraction: 0.75,
    unstartedCount: 2,
    ...over,
  };
}

function fieldProject(progress: any, over: Record<string, unknown> = {}): any {
  return {
    id: "p-r7",
    key: "r7",
    name: "体验现场",
    archived: false,
    outcomeCounts: { pending: 0, running: 0, review: 0, blocked: 0, done: 0 },
    sessionCount: 0,
    updatedAt: "2026-12-31T15:00:00.000Z",
    classicStatus: "active",
    progress,
    ...over,
  };
}

function makeMetrics(progress: number, totalLeaves: number, doneLeaves: number): TimelineMeasure {
  const slice = (leaves: number) => ({ fraction: totalLeaves > 0 ? leaves / totalLeaves : 0, leaves, titles: [] as string[] });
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

function makeActions() {
  return {
    patchLocal: vi.fn(),
    guardedPatchLocal: vi.fn(),
    setNotice: vi.fn(),
    replaceOutcome: vi.fn(),
    refreshSpace: vi.fn(async (_opts?: { silent?: boolean }) => {}),
    ensureView: vi.fn(async () => null),
    setAskReceipt: vi.fn(),
  };
}

function lensProps(over: Record<string, unknown> = {}): any {
  const project = fieldProject(makeProgress({ startedFraction: 0.75, unstartedCount: 0 }));
  return {
    project,
    detail: {
      id: project.id,
      key: project.key,
      name: project.name,
      archived: false,
      updatedAt: project.updatedAt,
      sessionCount: 0,
      outcomeCounts: project.outcomeCounts,
      goalContent: "# 体验目标首行\n第二行说明",
    },
    outcomes: [],
    sessions: [],
    artifacts: [],
    keyResults: [],
    local: {
      selectedOutcomeId: null,
      selectedVersionByOutcome: {},
      noteModes: {},
      noteDrafts: {},
      annotationDrafts: {},
      noteTargetsByOutcome: {},
    },
    registry: { views: {}, errors: {}, loading: {} },
    actions: makeActions(),
    askReceipts: {},
    isActive: true,
    onOpenCommission: () => {},
    ...over,
  };
}

describe("m6x field progress r7 · 模型口径", () => {
  it("unstartedCount 为 0 / 负数 / 非数时不显示「未启动 0 条」；>0 才按 floor 显示 N 条", () => {
    const base = makeProgress({ startedFraction: 0.82, unstartedCount: 0 });
    const zero = deriveSpaceProgress(fieldProject(base), [], [])!;
    expect(zero.pct).toBe(82);
    expect(zero.unstartedLabel).toBeUndefined();
    for (const text of [zero.summary, zero.detail, zero.mainLabel]) {
      expect(text).not.toContain("未启动 0 条");
    }
    // 摘要与主口径里不出现任何「未启动 N 条」；detail 只有既有的「未启动线单列展示」规则说明。
    expect(zero.summary).not.toContain("未启动");
    expect(zero.mainLabel).not.toContain("未启动");
    expect(zero.detail).not.toContain("未启动 0 条");

    for (const value of [-1, Number.NaN, Number.POSITIVE_INFINITY, undefined]) {
      expect(deriveSpaceProgress(fieldProject({ ...base, unstartedCount: value }), [], [])!.unstartedLabel).toBeUndefined();
    }
    // 0.9 floor 后为 0 → 不显示；1.9 floor 后为 1 → 只有确有未启动线才单列。
    expect(deriveSpaceProgress(fieldProject({ ...base, unstartedCount: 0.9 }), [], [])!.unstartedLabel).toBeUndefined();
    expect(deriveSpaceProgress(fieldProject({ ...base, unstartedCount: 1.9 }), [], [])!.unstartedLabel).toBe("未启动 1 条");
    expect(deriveSpaceProgress(fieldProject({ ...base, unstartedCount: 3 }), [], [])!.unstartedLabel).toBe("未启动 3 条");
  });

  it("keyResults fallback 的分子与分母只来自当前集合：proposed 行（即使异常混入）不入当前分桶也不入分母", () => {
    const base = fieldProject(null);
    const keyResults: any[] = [
      { lifecycle: "active" },
      { lifecycle: "achieved" },
      { lifecycle: "proposed" },
      { lifecycle: "proposed" },
      { lifecycle: "retired" },
      { lifecycle: "legacy_unreviewed" },
    ];
    const buckets = splitKeyResults(keyResults);
    expect(buckets.current.map((kr) => kr.lifecycle)).toEqual(["active", "achieved"]);
    expect(buckets.retired.map((kr) => kr.lifecycle)).toEqual(["retired"]);
    expect(buckets.legacy.map((kr) => kr.lifecycle)).toEqual(["legacy_unreviewed"]);
    expect(isCurrentKeyResult({ lifecycle: "proposed" } as any)).toBe(false);
    expect(isCurrentKeyResult({ lifecycle: "active" } as any)).toBe(true);
    expect(isCurrentKeyResult({ lifecycle: "pending_acceptance" } as any)).toBe(true);
    expect(isCurrentKeyResult({ lifecycle: "achieved" } as any)).toBe(true);
    expect(isCurrentKeyResult({ lifecycle: "rework" } as any)).toBe(true);

    const sp = deriveSpaceProgress(base, [], keyResults)!;
    expect(sp.source).toBe("keyResults");
    // 1 achieved / 2 current；旧口径（含 proposed/retired/legacy）会得到 1/6。
    expect(sp.label).toBe("1/2 项");
    expect(sp.pct).toBe(50);
    expect(sp.mainLabel).toBe("当前关键成果达成 1/2 项");
    expect(sp.label).not.toContain("/6");
    expect(sp.summary).not.toContain("/6");

    // 只有 proposed / retired / legacy 时没有当前关键成果 → 不得伪造 0/3 · 0%，落到成果或 null。
    const noneCurrent: any[] = [{ lifecycle: "proposed" }, { lifecycle: "retired" }, { lifecycle: "legacy_unreviewed" }];
    expect(deriveSpaceProgress(base, [], noneCurrent)).toBeNull();
  });
});

describe("m6x field progress r7 · 真实 SQLite 投影", () => {
  it("startedStreams=0 回退叶子：分子/分母同取 fallback 时间线集合，未启动线只单列不进该分数", () => {
    const dir = mkdtempSync(join(tmpdir(), "m6x-r7-fallback-"));
    let storage: SqliteStorage | null = null;
    try {
      storage = SqliteStorage.open({ dataDir: dir, lock: false, memoryAccessRetention: false });
      const project = storage.createProject({ key: "m6x-r7-fallback", name: "回退同源核验", type: "code" });
      const stream = storage.createStream({ projectKey: project.key, name: "尚未开工线", weight: 30, actorId: "owner" });
      expect(stream).not.toBeNull();

      // 两条归属项目、未归属任何 stream 的 fallback 时间线：A 1/3 叶子完成、B 1/2 叶子完成。
      const treeA = makeMetrics(1 / 3, 3, 1);
      const treeB = makeMetrics(0.5, 2, 1);
      const trees: Array<[string, TimelineMeasure]> = [
        ["r7-fallback-host-a", treeA],
        ["r7-fallback-host-b", treeB],
      ];
      for (const [hostId, metrics] of trees) {
        const sess = storage.upsertSession({ host: "dsh", sessionId: hostId, status: "active", title: `直接时间线 ${hostId}` });
        storage.claimSessionToProject(sess.sessionUid, project.projectId, null);
        storage.upsertTimelineLink({ dshSessionId: hostId, dshTreeId: `tree-${hostId}`, treeTitle: "回退树", metrics });
      }

      const detail = storage.getProjectDetail(project.key)!;
      const progress = detail.project.progress as any;
      const fallbackOnly = computeHonestProgress([{ metrics: treeA }, { metrics: treeB }]);
      // 同一集合核验：完成的 2 个叶子来自 {A,B}，分母 5 个叶子也来自 {A,B}；未启动线 0 叶子不参与该分数。
      expect(fallbackOnly.doneLeaves).toBe(2);
      expect(fallbackOnly.totalLeaves).toBe(5);
      expect(fallbackOnly.fraction).toBeCloseTo(0.4, 12);
      expect(progress.doneLeaves).toBe(fallbackOnly.doneLeaves);
      expect(progress.totalLeaves).toBe(fallbackOnly.totalLeaves);
      expect(progress.fraction).toBeCloseTo(fallbackOnly.fraction, 12);
      expect(progress.startedFraction).toBeNull();
      expect(progress.unstartedCount).toBe(1);

      // 展示层：主口径如实尚未启动（不伪造 0%），叶子 2/5 与未启动 1 条分列，不混成未标注等式。
      const sp = deriveSpaceProgress({ ...fieldProject(null), progress: { ...progress } }, [], [])!;
      expect(sp.pct).toBeNull();
      expect(sp.source).toBe("classic");
      expect(sp.label).toBe("2/5 项");
      expect(sp.mainLabel).toBe("已启动工作线加权：尚未启动");
      expect(sp.summary).toBe("已启动工作线加权 · 尚未启动");
      expect(sp.unstartedLabel).toBe("未启动 1 条");
    } finally {
      if (storage) storage.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("proposed KR 不在真实 SQL 投影/当前条目/fallback 分母；owner 批准后才写入当前 KR", () => {
    const dir = mkdtempSync(join(tmpdir(), "m6x-r7-proposed-"));
    let storage: SqliteStorage | null = null;
    try {
      storage = SqliteStorage.open({ dataDir: dir, lock: false, memoryAccessRetention: false });
      const project = storage.createProject({ key: "m6x-r7-proposed", name: "提案边界核验", type: "code" });
      const spec = { requiredKinds: ["link"] as const, minValidDeliveries: 1 };
      const makeProposal = (title: string) =>
        storage!.createKrProposal({
          projectKey: project.key,
          title,
          deliverable: `${title}的交付物`,
          visibleOutcome: `${title}的可见成果`,
          acceptance: `${title}的验收标准`,
          spec,
          rationale: "由伙伴提议，等待 owner 认可",
          openQuestions: [],
          proposedByKind: "bot",
          proposedById: "bot:r7-proposer",
        });
      const p1 = makeProposal("未认可的提案一");
      const p2 = makeProposal("未认可的提案二");
      expect(p1?.status).toBe("proposed");
      expect(p2?.status).toBe("proposed");

      const before = storage.getProjectDetail(project.key)!;
      // 真实 SQL：listKeyResults 只读 sf_project_key_results；sf_kr_proposals 仅随 detail.krProposals 返回。
      expect(before.keyResults).toHaveLength(0);
      expect(before.krProposals.map((p) => p.status)).toEqual(["proposed", "proposed"]);
      expect(before.keyResults.some((kr) => String(kr.lifecycle) === "proposed")).toBe(false);

      // fallback 分支（无 classic 进度）下，proposed 提案不得把进度变成 0/2 项 · 0%。
      const base = fieldProject(null);
      expect(deriveSpaceProgress(base, [], before.keyResults as any)).toBeNull();

      // owner 批准第一条后才写入 sf_project_key_results（lifecycle='active'）；第二条仍为 proposed。
      const settled = storage.settleKrProposalApproval(p1!.proposalId, "owner", null, "同意");
      expect(settled?.keyResult.lifecycle).toBe("active");
      const after = storage.getProjectDetail(project.key)!;
      expect(after.keyResults).toHaveLength(1);
      expect(after.keyResults[0]!.title).toBe("未认可的提案一");
      expect(after.keyResults[0]!.lifecycle).toBe("active");
      expect(after.krProposals.filter((p) => p.status === "proposed").map((p) => p.title)).toEqual(["未认可的提案二"]);

      // 同一渲染口径：已认可 1 条进分母，未认可的第二条仍在提案表，不入当前条目与分母。
      const sp = deriveSpaceProgress(base, [], after.keyResults as any)!;
      expect(sp.source).toBe("keyResults");
      expect(sp.label).toBe("0/1 项");
      expect(sp.mainLabel).toBe("当前关键成果达成 0/1 项");
      expect(sp.label).not.toContain("0/2");
    } finally {
      if (storage) storage.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});

describe("m6x field progress r7 · 组件真实同源与新鲜度", () => {
  it("FieldReviewLens 挂载与 updatedAt 变化零补拉；点开抽屉才静默 refreshSpace 并显示快照更新时间", async () => {
    const fetchSpy = vi.fn(() => {
      throw new Error("不应从 FieldReviewLens 发起 /projects 补拉");
    });
    vi.stubGlobal("fetch", fetchSpy);
    const actions = makeActions();
    const props = lensProps({ actions });
    const { rerender } = render(createElement(FieldReviewLens, props));

    expect(screen.getByTestId("field-progress-pct").textContent).toBe("已启动工作线加权 75% · 完成叶子 2/4 项");
    expect(screen.queryByTestId("field-progress-unstarted")).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(actions.refreshSpace).not.toHaveBeenCalled();

    // updatedAt 变化：旧实现会重新 listClassicProjects；现在不产生任何请求/刷新。
    const nextAt = "2026-12-31T16:30:00.000Z";
    rerender(createElement(FieldReviewLens, { ...props, project: { ...props.project, updatedAt: nextAt } }));
    await Promise.resolve();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(actions.refreshSpace).not.toHaveBeenCalled();
    expect(screen.getByTestId("field-progress-pct").textContent).toContain("已启动工作线加权 75%");

    fireEvent.click(document.getElementById("field-progress-strip")!);
    expect(screen.getByRole("heading", { name: "目标进度与关键成果" })).toBeTruthy();
    expect(actions.refreshSpace).toHaveBeenCalledTimes(1);
    expect(actions.refreshSpace).toHaveBeenCalledWith({ silent: true });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(screen.getByTestId("field-progress-drawer-main").textContent).toBe("已启动工作线加权 75%");
    expect(screen.queryByTestId("field-progress-drawer-unstarted")).toBeNull();
    expect(screen.getByTestId("field-progress-updated-at").textContent).toBe(`进度数据更新于 ${formatDateTime(nextAt)}`);
  });

  it("确有未启动线时正文与抽屉都显示同一 N 条；0 条与 N 条互斥", () => {
    const props = lensProps({
      project: fieldProject(makeProgress({ startedFraction: 0.5, unstartedCount: 2 })),
    });
    const { rerender } = render(createElement(FieldReviewLens, props));
    expect(screen.getByTestId("field-progress-unstarted").textContent).toBe("未启动 2 条");
    fireEvent.click(document.getElementById("field-progress-strip")!);
    expect(screen.getByTestId("field-progress-drawer-unstarted").textContent).toBe("未启动 2 条");

    rerender(
      createElement(FieldReviewLens, {
        ...props,
        project: { ...props.project, progress: { ...props.project.progress, unstartedCount: 0 } },
      }),
    );
    expect(screen.queryByTestId("field-progress-unstarted")).toBeNull();
    expect(screen.queryByTestId("field-progress-drawer-unstarted")).toBeNull();
    expect(screen.getByTestId("field-progress-pct").textContent).toContain("已启动工作线加权 50%");
    expect(screen.getByTestId("field-progress-drawer-main").textContent).toBe("已启动工作线加权 50%");
  });

  it("真实 FieldSpacePage：首帧不重复补拉 /projects；点开抽屉后正文与抽屉同步到真实 API 的新快照", async () => {
    let backend: MockBackend | null = null;
    backend = makeBackend();
    backend.spaces[0].progress = {
      state: "in_progress",
      label: "进行中",
      fraction: 0.35,
      totalLeaves: 20,
      doneLeaves: 7,
      activeLeaves: 13,
      blockedLeaves: 0,
      startedFraction: 0.5,
      unstartedCount: 2,
    };
    vi.stubGlobal("fetch", backend.fetchMock);
    window.sessionStorage.setItem(LAST_SPACE_KEY, "p-a");
    render(createElement(FieldSpacePage));

    const pct = await screen.findByTestId("field-progress-pct");
    expect(pct.textContent).toContain("已启动工作线加权 50%");
    expect(screen.getByTestId("field-progress-unstarted").textContent).toBe("未启动 2 条");

    // 页面自身那轮 loadProjects 只发一次 GET /projects；旧实现 FieldReviewLens 会再补拉一次（共 2 次）。
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(backend.callsTo("GET", "/superfish/api/projects")).toHaveLength(1);
    const classicDetailBefore = backend.callsTo("GET", "/superfish/api/projects/ka").length;

    // 模拟后端真实变化：另一会话完成工作、未启动线归零，并新增一条 owner 已认可 KR。
    backend.spaces[0].progress = {
      state: "in_progress",
      label: "进行中",
      fraction: 0.45,
      totalLeaves: 20,
      doneLeaves: 9,
      activeLeaves: 11,
      blockedLeaves: 0,
      startedFraction: 0.9,
      unstartedCount: 0,
    };
    const sample = backend.spaces[0].keyResults[0];
    backend.spaces[0].keyResults.unshift({
      ...sample,
      krId: "kr-r7-new",
      title: "新认可的关键成果",
      lifecycle: "active",
      status: "pending",
    });

    fireEvent.click(document.getElementById("field-progress-strip")!);
    // 打开瞬间正文与抽屉先显示同一份旧快照，绝不先跳一个不一致的数。
    expect(screen.getByTestId("field-progress-drawer-main").textContent).toBe("已启动工作线加权 50%");
    expect(screen.getByTestId("field-progress-pct").textContent).toContain("已启动工作线加权 50%");

    // 真实 API 刷新回来后，正文与抽屉在同一次 render 中同步到 90%，0 条未启动隐藏，KR 列表同源更新。
    await waitFor(() => expect(screen.getByTestId("field-progress-drawer-main").textContent).toBe("已启动工作线加权 90%"));
    await waitFor(() => expect(screen.getByTestId("field-progress-pct").textContent).toContain("已启动工作线加权 90%"));
    expect(screen.queryByTestId("field-progress-unstarted")).toBeNull();
    expect(screen.queryByTestId("field-progress-drawer-unstarted")).toBeNull();
    await waitFor(() => expect(document.querySelector('[data-kr-panel="kr-r7-new"]')).toBeTruthy());
    expect(screen.getByTestId("field-kr-summary").textContent).toBe("当前 3 · 已退役 0 · 历史未评审 1");
    expect(screen.getByTestId("field-progress-updated-at").textContent).toContain("进度数据更新于");
    expect(backend.callsTo("GET", "/superfish/api/projects/ka").length).toBeGreaterThan(classicDetailBefore);
  });
});
