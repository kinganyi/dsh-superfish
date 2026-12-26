// @vitest-environment jsdom
/**
 * IN-010 — evolution page hides the 「酝酿与暂缓」 and 「反馈记录」 tabs and the
 * background auto-preflight controller replaces the manual brewing workbench.
 *
 * Fixtures below are synthetic test data only.
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const swrData = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../src/client/hooks/useSwrSuperfish.ts", () => ({
  useSwrSuperfish: (path: string) => ({
    data: swrData.get(path) ?? null,
    error: null,
    isLoading: false,
    isValidating: false,
    fetchedAt: 0,
    ts: "",
    mutate: () => {},
    refresh: async () => {},
  }),
}));

vi.mock("../src/client/hooks/usePolling.ts", () => ({
  usePolling: () => {},
}));

vi.mock("../src/client/api.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/client/api.ts")>();
  return {
    ...actual,
    fetchSuperfish: vi.fn(async () => ({
      ok: false as const,
      code: "TEST_STUB",
      message: "测试桩未连接",
      durationMs: 0,
      ts: "",
    })),
  };
});

import { EvolutionPage } from "../src/client/pages/EvolutionPage.tsx";
import {
  autoBrewingBackoffMs,
  createAutoBrewingRunner,
  createEngineAutoBrewingRunner,
} from "../src/app/evolution/auto-brewing.ts";

const NOW_ISO = "2026-12-27T00:00:00.000Z";

function makeProposal(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    proposalId: "adm_test_001",
    scopeId: "通用经验",
    kind: "lesson",
    riskTier: "low",
    title: "把重复踩坑整理成一条可复用经验",
    body: "把重复踩坑整理成一条可复用经验，写清适用边界与做法。",
    status: "proposed",
    readyState: "ready",
    coldStart: false,
    preflight: {
      passed: true,
      structureOk: true,
      sizeOk: true,
      conflictCount: 0,
      conflictSummary: null,
      replayTotalCases: 0,
      replayPassedCases: 0,
      replayFailedTitles: [],
      coldStart: true,
      blockingReason: null,
    },
    storyCard: {
      headline: "一条待你确认的经验",
      originStory: "来自最近一次复盘。",
      evidenceBasis: "同场景下重复出现的做法。",
      proposedTitle: "把重复踩坑整理成一条可复用经验",
      proposedBody: "把重复踩坑整理成一条可复用经验，写清适用边界与做法。",
      impactSummary: "让后续同类工作少走弯路。",
      safetyBadge: "可回滚",
      preflightBadge: "预检通过",
      preflightSummary: "结构和长度均通过",
      coldStartNote: null,
      provenanceKind: "admission",
      provenanceId: "adm_test_001",
    },
    editCount: 0,
    adoptedEditId: null,
    publishedEntryId: null,
    proposedBy: "worker-1",
    proposedAt: NOW_ISO,
    decidedBy: null,
    decidedAt: null,
    aiDelegation: null,
    ...overrides,
  };
}

function makeInbox(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ready: [],
    brewing: [],
    highRiskApprovals: [],
    metrics: {
      readyCount: 0,
      brewingCount: 0,
      adoptedTotal: 0,
      editAdoptedTotal: 0,
      rejectedTotal: 0,
      signalsDistilled: 0,
      activeCases: 0,
    },
    recentSignals: [],
    signalsTotal: 0,
    signalsTotalDistilled: 0,
    analysisOverview: {
      vaultTotalDocs: 0,
      vaultAnalyzedDocs: 0,
      corpusTotalSegments: 0,
      corpusTriagedSegments: 0,
      corpusHighValueSegments: 0,
      corpusJunkSegments: 0,
      analystSessionsExcluded: 0,
      recentBatches: [],
    },
    maxReadyPerScope: 3,
    ...overrides,
  };
}

function seedEvolution(inbox: Record<string, unknown>): void {
  swrData.clear();
  swrData.set("/evolution/inbox", inbox);
  swrData.set("/evolution/tasks", []);
  swrData.set("/overview", { counts: { pendingDecisions: 1, readyDecisions: 1, memories: 2 } });
}

function renderPage() {
  return render(
    <EvolutionPage isActive hasOpenOverlay={false} onInspectProvenance={() => {}} onOverviewChanged={() => {}} />,
  );
}

function buttonTexts(): string[] {
  return Array.from(document.querySelectorAll("button, a")).map((el) =>
    `${el.textContent ?? ""} ${el.getAttribute("aria-label") ?? ""} ${el.getAttribute("title") ?? ""}`,
  );
}

beforeEach(() => {
  swrData.clear();
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("IN-010 EvolutionPage: only triage + engine tabs are visible", () => {
  it("页签栏只剩待拍板/分析引擎；酝酿与暂缓、反馈记录、前往酝酿与暂缓均不在 DOM", () => {
    seedEvolution(makeInbox({ ready: [makeProposal()] }));
    renderPage();

    const tabs = screen.getAllByRole("tab");
    expect(tabs).toHaveLength(2);
    expect(tabs[0]!.textContent ?? "").toMatch(/^待拍板/);
    expect(tabs[1]!.textContent ?? "").toMatch(/^分析引擎/);
    expect(screen.queryByRole("tab", { name: /酝酿与暂缓/ })).toBeNull();
    expect(screen.queryByRole("tab", { name: /反馈记录/ })).toBeNull();
    expect(document.body.textContent ?? "").not.toContain("酝酿与暂缓");
    expect(document.body.textContent ?? "").not.toContain("反馈记录");
    expect(document.body.innerHTML).not.toContain("前往酝酿与暂缓");
    expect(buttonTexts().filter((text) => /酝酿与暂缓|反馈记录|前往酝酿/.test(text))).toEqual([]);
  });

  it("点击与方向键只在两个可见页签之间循环，绝不聚焦/切到隐藏项", () => {
    seedEvolution(makeInbox({ ready: [makeProposal()] }));
    renderPage();

    expect(screen.getAllByText("把重复踩坑整理成一条可复用经验").length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("tab", { name: /分析引擎/ }));
    expect(screen.getByRole("tab", { name: /分析引擎/ }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByLabelText("发起分析")).toBeTruthy();
    expect(screen.queryAllByText("把重复踩坑整理成一条可复用经验")).toHaveLength(0);

    fireEvent.click(screen.getByRole("tab", { name: /待拍板/ }));
    expect(screen.getAllByText("把重复踩坑整理成一条可复用经验").length).toBeGreaterThan(0);
    const triageTab = screen.getByRole("tab", { name: /待拍板/ });
    triageTab.focus();
    fireEvent.keyDown(triageTab, { key: "ArrowRight" });
    expect(screen.getByRole("tab", { name: /分析引擎/ }).getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(screen.getByRole("tab", { name: /分析引擎/ }));
    fireEvent.keyDown(document.activeElement as Element, { key: "ArrowRight" });
    expect(screen.getByRole("tab", { name: /待拍板/ }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getAllByRole("tab")).toHaveLength(2);
  });

  it("空态改成后台自动预检白话说明，字号 ≥15px 且无旧引导", () => {
    seedEvolution(makeInbox({ brewing: [makeProposal({ proposalId: "adm_brewing_hidden", readyState: "brewing" })] }));
    renderPage();

    expect(screen.getByText("暂无待你拍板的提案")).toBeTruthy();
    const line = screen.getByText(/系统会在后台自动完成预检，成熟的提案会自动送到这里。/);
    expect(Number.parseFloat((line as HTMLElement).style.fontSize)).toBeGreaterThanOrEqual(15);
    expect(document.body.textContent ?? "").not.toMatch(/酝酿与暂缓|反馈记录|前往酝酿/);
    expect(buttonTexts().filter((text) => /酝酿与暂缓|反馈记录|前往酝酿/.test(text))).toEqual([]);
  });

  it("源码级守卫：隐藏页签的 id/setView 分支已清除，Activity 的 Brewing/Signals/distilledSignalsTotal 导出保留", () => {
    const page = readFileSync(join(process.cwd(), "src/client/pages/EvolutionPage.tsx"), "utf8");
    const activity = readFileSync(join(process.cwd(), "src/client/pages/evolution/Activity.tsx"), "utf8");
    expect(page).not.toContain('id: "brewing"');
    expect(page).not.toContain('id: "signals"');
    expect(page).not.toContain("前往酝酿与暂缓");
    expect(page).not.toMatch(/setView\([^\n]*(brewing|signals)/);
    expect(page).not.toMatch(/view\s*===\s*"(brewing|signals)"/);
    expect(page).toContain('{ id: "triage", title: "待拍板", count: pendingDecisionCount }');
    expect(page).toContain('{ id: "engine", title: "分析引擎", count: runningBatchCount }');
    expect(activity).toContain("export function Brewing");
    expect(activity).toContain("export function Signals");
    expect(activity).toContain("export function distilledSignalsTotal");
  });
});

type PreflightStub = (proposalId: string) => Promise<unknown> | unknown;

const brewingResult = { ok: true as const, data: { readyState: "brewing" }, effects: [] };
const readyResult = { ok: true as const, data: { readyState: "ready" }, effects: [] };
const failedResult = { ok: false as const, code: "PREFLIGHT_FAILED", message: "预检失败", effects: [] };

async function flushMicrotasks(rounds = 20): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

describe("IN-010 auto-brewing controller", () => {
  it("start() 后首次到期调用 preflight；未 ready 在 baseCooldownMs 内不重复，退避逐次拉长并封顶", async () => {
    let now = 1_000_000;
    const preflight = vi.fn<PreflightStub>(async () => brewingResult);
    let timerCallback: (() => void) | null = null;
    const setIntervalFn = vi.fn((cb: () => void) => {
      timerCallback = cb;
      return { unref: vi.fn() };
    });
    const runner = createAutoBrewingRunner({
      listBrewing: () => [{ proposalId: "p1" }],
      preflight,
      now: () => now,
      intervalMs: 30_000,
      baseCooldownMs: 100,
      maxCooldownMs: 250,
      setIntervalFn,
      clearIntervalFn: vi.fn(),
    });

    runner.start();
    await flushMicrotasks();
    expect(setIntervalFn).toHaveBeenCalledTimes(1);
    expect(setIntervalFn.mock.calls[0]![1]).toBe(30_000);
    expect(preflight).toHaveBeenCalledTimes(1);
    expect(runner.snapshot()).toEqual([{ proposalId: "p1", failCount: 1, nextEligibleAt: 1_000_100 }]);

    await runner.tick();
    expect(preflight).toHaveBeenCalledTimes(1); // 冷却期内不重复
    now += 99;
    await runner.tick();
    expect(preflight).toHaveBeenCalledTimes(1);
    now += 1;
    await runner.tick();
    expect(preflight).toHaveBeenCalledTimes(2); // 到 100ms 退避点
    expect(runner.snapshot()[0]!.nextEligibleAt).toBe(1_000_300); // 第二次失败：+200
    now += 199;
    await runner.tick();
    expect(preflight).toHaveBeenCalledTimes(2);
    now += 1;
    await runner.tick();
    expect(preflight).toHaveBeenCalledTimes(3); // 到 300ms
    expect(runner.snapshot()[0]!.nextEligibleAt).toBe(1_000_550); // 第三次失败：+250 封顶
    now += 249;
    await runner.tick();
    expect(preflight).toHaveBeenCalledTimes(3);
    now += 1;
    await runner.tick();
    expect(preflight).toHaveBeenCalledTimes(4);
    expect(runner.snapshot()[0]!.nextEligibleAt).toBe(1_000_800); // 封顶后仍是 250

    // Also: the injected interval callback drives a tick on its own.
    now += 250;
    timerCallback!();
    await flushMicrotasks();
    expect(preflight).toHaveBeenCalledTimes(5);
    expect(autoBrewingBackoffMs(1, 100, 250)).toBe(100);
    expect(autoBrewingBackoffMs(2, 100, 250)).toBe(200);
    expect(autoBrewingBackoffMs(3, 100, 250)).toBe(250);
  });

  it("提案变为 ready 或 listBrewing 不再返回它后，从追踪 Map 删除且不再调用", async () => {
    let now = 0;
    let listed = [{ proposalId: "p1" }, { proposalId: "p2" }];
    const preflight = vi.fn<PreflightStub>(async (id) => (id === "p1" ? readyResult : brewingResult));
    const runner = createAutoBrewingRunner({ listBrewing: () => listed, preflight, now: () => now, baseCooldownMs: 100 });

    await runner.tick();
    expect(preflight.mock.calls.map((call) => call[0])).toEqual(["p1", "p2"]);
    expect(runner.snapshot().map((entry) => entry.proposalId)).toEqual(["p2"]); // p1 已离开 brewing
    listed = [{ proposalId: "p2" }]; // 真实 getEvolutionInbox 在 p1 变 ready 后就不再返回它
    const callsAfterReady = preflight.mock.calls.length;
    await runner.tick();
    expect(preflight.mock.calls.length).toBe(callsAfterReady); // p2 冷却中，也不会再调 p1

    listed = []; // p2 也不再处于 brewing（被摘走/已决定）
    await runner.tick();
    expect(runner.snapshot()).toEqual([]);
    await runner.tick();
    expect(preflight.mock.calls.length).toBe(callsAfterReady);
  });

  it("tick 防重入：上一轮未 resolve 时连续 tick 不并发执行 preflight", async () => {
    let release!: (value: unknown) => void;
    const gate = new Promise((resolve) => { release = resolve; });
    const preflight = vi.fn<PreflightStub>(() => gate);
    const runner = createAutoBrewingRunner({ listBrewing: () => [{ proposalId: "p1" }], preflight, now: () => 0 });

    const first = runner.tick();
    expect(preflight).toHaveBeenCalledTimes(1);
    await runner.tick(); // 上一轮还挂着 → 直接跳过
    expect(preflight).toHaveBeenCalledTimes(1);
    release(brewingResult);
    await first;
    expect(runner.snapshot()[0]!.failCount).toBe(1);
    await runner.tick(); // 冷却中，仍不调用
    expect(preflight).toHaveBeenCalledTimes(1);
  });

  it("单提案抛错或返回 ok:false 只记该提案失败，同批次后续照常处理且不产生未处理拒绝", async () => {
    const seen: string[] = [];
    const preflight = vi.fn<PreflightStub>(async (id) => {
      seen.push(id);
      if (id === "p1") throw new Error("boom");
      if (id === "p2") return failedResult;
      return readyResult;
    });
    const runner = createAutoBrewingRunner({
      listBrewing: () => [{ proposalId: "p1" }, { proposalId: "p2" }, { proposalId: "p3" }],
      preflight,
      now: () => 42,
      baseCooldownMs: 10,
    });
    const unhandled: unknown[] = [];
    const listener = (reason: unknown): void => { unhandled.push(reason); };
    process.on("unhandledRejection", listener);
    try {
      await expect(runner.tick()).resolves.toBeUndefined();
      await new Promise((resolve) => setTimeout(resolve, 0));
    } finally {
      process.off("unhandledRejection", listener);
    }
    expect(seen).toEqual(["p1", "p2", "p3"]);
    expect(unhandled).toEqual([]);
    expect(runner.snapshot().map((entry) => `${entry.proposalId}:${entry.failCount}`)).toEqual(["p1:1", "p2:1"]);
  });

  it("每轮最多处理 batchSize 个到期提案，逐个 await 顺序执行", async () => {
    const events: string[] = [];
    const preflight = vi.fn<PreflightStub>(async (id) => {
      events.push(`start:${id}`);
      await Promise.resolve();
      events.push(`end:${id}`);
      return brewingResult;
    });
    const runner = createAutoBrewingRunner({
      listBrewing: () => ["p1", "p2", "p3", "p4", "p5", "p6"].map((proposalId) => ({ proposalId })),
      preflight,
      now: () => 0,
      baseCooldownMs: 100,
      batchSize: 2,
    });
    await runner.tick();
    expect(events).toEqual(["start:p1", "end:p1", "start:p2", "end:p2"]);
    expect(preflight).toHaveBeenCalledTimes(2);
    await runner.tick();
    expect(preflight.mock.calls.slice(2).map((call) => call[0])).toEqual(["p3", "p4"]);
    expect(preflight).toHaveBeenCalledTimes(4);
  });

  it("stop() 后 tick 无操作；重复 stop/start 不叠加多个 interval，句柄 unref 被调用", async () => {
    let now = 0;
    const preflight = vi.fn<PreflightStub>(async () => brewingResult);
    const unref = vi.fn();
    let timerCallback: (() => void) | null = null;
    const setIntervalFn = vi.fn((cb: () => void) => { timerCallback = cb; return { unref }; });
    const clearIntervalFn = vi.fn();
    const runner = createAutoBrewingRunner({
      listBrewing: () => [{ proposalId: "p1" }],
      preflight,
      now: () => now,
      baseCooldownMs: 100,
      setIntervalFn,
      clearIntervalFn,
    });

    runner.start();
    await flushMicrotasks();
    expect(setIntervalFn).toHaveBeenCalledTimes(1);
    expect(unref).toHaveBeenCalledTimes(1);
    expect(preflight).toHaveBeenCalledTimes(1);
    runner.start(); // 幂等：不再建第二个 interval
    await flushMicrotasks();
    expect(setIntervalFn).toHaveBeenCalledTimes(1);
    expect(preflight).toHaveBeenCalledTimes(1);

    runner.stop();
    runner.stop();
    expect(clearIntervalFn).toHaveBeenCalledTimes(1);
    await runner.tick();
    expect(preflight).toHaveBeenCalledTimes(1);
    now += 10_000;
    await runner.tick();
    expect(preflight).toHaveBeenCalledTimes(1);
    timerCallback!(); // 旧句柄触发也无效（stopped）
    await flushMicrotasks();
    expect(preflight).toHaveBeenCalledTimes(1);

    runner.start(); // start 后可恢复
    await flushMicrotasks();
    expect(setIntervalFn).toHaveBeenCalledTimes(2);
    now += 100;
    await runner.tick();
    expect(preflight).toHaveBeenCalledTimes(2);
    runner.stop();
  });

  it("createEngineAutoBrewingRunner 适配真实 engine 形状：ok:false 记失败退避，ready 返回后移除", async () => {
    let now = 0;
    let listedInInbox = true;
    const engine = {
      getEvolutionInbox: vi.fn(() => ({
        ok: true as const,
        data: { brewing: listedInInbox ? [{ proposalId: "p1" }] : [] },
        effects: [],
      })),
      preflightEvolutionProposal: vi.fn(() => failedResult),
    };
    const runner = createEngineAutoBrewingRunner(engine, { now: () => now, baseCooldownMs: 50, maxCooldownMs: 400 });

    await runner.tick();
    expect(engine.preflightEvolutionProposal).toHaveBeenCalledWith("p1");
    expect(engine.preflightEvolutionProposal).toHaveBeenCalledTimes(1);
    expect(runner.snapshot()[0]).toMatchObject({ proposalId: "p1", failCount: 1, nextEligibleAt: 50 });
    await runner.tick();
    expect(engine.preflightEvolutionProposal).toHaveBeenCalledTimes(1); // 退避期内不重试
    now += 49;
    await runner.tick();
    expect(engine.preflightEvolutionProposal).toHaveBeenCalledTimes(1);
    now += 1;
    await runner.tick();
    expect(engine.preflightEvolutionProposal).toHaveBeenCalledTimes(2);
    expect(runner.snapshot()[0]).toMatchObject({ proposalId: "p1", failCount: 2, nextEligibleAt: 150 });

    engine.preflightEvolutionProposal.mockReturnValueOnce(readyResult);
    now += 200;
    await runner.tick();
    expect(engine.preflightEvolutionProposal).toHaveBeenCalledTimes(3);
    listedInInbox = false;
    expect(runner.snapshot()).toEqual([]);
    await runner.tick();
    expect(engine.preflightEvolutionProposal).toHaveBeenCalledTimes(3);
  });
});
