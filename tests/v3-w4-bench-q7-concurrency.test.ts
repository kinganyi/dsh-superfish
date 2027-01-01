/**
 * w4-bench — Q7 高并发基线脚本自测（纯逻辑 + 变异自证 + 子进程 --self-test 冒烟）。
 * 不触正式库，不启动宿主；runQueueLevel 的 worker_threads 冒烟在 --self-test 内做（临时目录）。
 */
import { spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  evaluateClaimIntegrity, computeFairness, summarize, parseLevels,
  evaluateQueueFairnessGate, buildMarkdown,
} from "../scripts/verify-3.0-q7-concurrency.mjs";

describe("w4-bench Q7 并发脚本自测", () => {
  it("summarize 的 p50/p95/p99 是最近秩且可复现", () => {
    const s = summarize([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(s.count).toBe(10);
    expect(s.min).toBe(1);
    expect(s.max).toBe(10);
    expect(s.p50).toBe(5);
    expect(s.p95).toBe(10);
    expect(s.p99).toBe(10);
  });

  it("正常并发认领集合：0 重复、0 漏认领、0 越权 → 硬红线 PASS", () => {
    const claims = [{ taskId: "t1", scope: "p0" }, { taskId: "t2", scope: "p1" }];
    const r = evaluateClaimIntegrity(claims, { expectedTaskIds: ["t1", "t2"], scopeByTask: new Map([["t1", "p0"], ["t2", "p1"]]) });
    expect(r.duplicateClaims).toBe(0);
    expect(r.missingTasks).toBe(0);
    expect(r.scopeMismatch).toBe(0);
    expect(r.ok).toBe(true);
  });

  it("变异自证：非原子双认领 mock（同一任务被两个认领者成功）必须被检测为 duplicate>0 且 ok=false", () => {
    const claims = [{ taskId: "t1", scope: "p0" }, { taskId: "t2", scope: "p1" }, { taskId: "t1", scope: "p0" }];
    const r = evaluateClaimIntegrity(claims, { expectedTaskIds: ["t1", "t2"], scopeByTask: new Map([["t1", "p0"], ["t2", "p1"]]) });
    expect(r.duplicateClaims).toBe(1);
    expect(r.ok).toBe(false);
  });

  it("变异自证：跨项目越权（scope 与任务归属不符）必须被计为 isolation violation", () => {
    const r = evaluateClaimIntegrity([{ taskId: "t1", scope: "p1" }], { expectedTaskIds: ["t1"], scopeByTask: new Map([["t1", "p0"]]) });
    expect(r.scopeMismatch).toBe(1);
    expect(r.ok).toBe(false);
  });

  it("公平性观察：同项目连续 4 条 → maxConsecutiveStreak=4、rotatesAfter3=false（违反参考规则）", () => {
    const claims = ["p0", "p0", "p0", "p0", "p1", "p1"].map((s, i) => ({ taskId: "t" + i, scope: s }));
    const f = computeFairness(claims);
    expect(f.maxConsecutiveStreak).toBe(4);
    expect(f.rotatesAfter3).toBe(false);
  });

  it("parseLevels 解析、去重排序", () => {
    expect(parseLevels("16,1,8,32,8")).toEqual([1, 8, 16, 32]);
    expect(() => parseLevels("")).toThrow();
  });

  it("O-1 公平与错误门禁：正常全过；streak 超限、starved 非空、errors>0 均响亮判 FAIL（含非首档）", () => {
    const good = [
      { concurrency: 1, errors: 0, fairness: { maxConsecutiveStreak: 3, starvedInFirst60: [] } },
      { concurrency: 32, errors: 0, fairness: { maxConsecutiveStreak: 3, starvedInFirst60: [] } },
    ];
    expect(evaluateQueueFairnessGate(good).pass).toBe(true);
    // 复刻盲审报告点名的旧基线实例（streak=60 且 starved 3 个 scope，isolation/dup 却为 0）
    const legacyBad = [
      { concurrency: 1, errors: 0, fairness: { maxConsecutiveStreak: 60, starvedInFirst60: ["q7-proj-1", "q7-proj-2", "q7-proj-3"] } },
      { concurrency: 32, errors: 0, fairness: { maxConsecutiveStreak: 60, starvedInFirst60: ["q7-proj-1", "q7-proj-2", "q7-proj-3"] } },
    ];
    const g = evaluateQueueFairnessGate(legacyBad);
    expect(g.pass).toBe(false);
    expect(g.failingLevels.length).toBe(2);
    // 仅非首档出错/超限时也必须 FAIL（防只看 levels[0]）
    expect(evaluateQueueFairnessGate([good[0], { concurrency: 32, errors: 5, fairness: { maxConsecutiveStreak: 1, starvedInFirst60: [] } }]).pass).toBe(false);
    expect(evaluateQueueFairnessGate([good[0], { concurrency: 32, errors: 0, fairness: { maxConsecutiveStreak: 1, starvedInFirst60: ["p9"] } }]).pass).toBe(false);
    // 阈值可调与显式关闭
    expect(evaluateQueueFairnessGate(legacyBad, { maxStreakLimit: 60, enabled: false }).pass).toBe(true);
  });

  it("Y-4 buildMarkdown 汇总所有 levels 且如实标红失败档位，不再只看 levels[0] 误报达标", () => {
    const levels = [
      { concurrency: 1, errors: 0, fairness: { maxConsecutiveStreak: 1, starvedInFirst60: [] } },
      { concurrency: 32, errors: 0, fairness: { maxConsecutiveStreak: 60, starvedInFirst60: ["q7-proj-2"] } },
    ];
    const fg = evaluateQueueFairnessGate(levels, { maxStreakLimit: 3 });
    const md = buildMarkdown({
      generatedAt: "2026-12-28T01:00:00.000Z", commit: "abc1234", node: process.version,
      environment: { cpuModel: "test", cpuCores: 8, totalMemMiB: 32000 },
      disclaimer: "test", http: { crossProject: { byProject: [], starvedProjects: [] }, maxConcurrent: { inFlightPeakMax: 1 } },
      queue: { levels },
      fairnessGate: fg, hardRedLines: { isolationViolations: 0, duplicateSideEffects: 0, pass: true },
      verdict: "FAIL", pass: false,
    });
    expect(md).toContain("公平门禁 FAIL");
    expect(md).toContain("并发32");
    expect(md).toContain("q7-proj-2");
    expect(md).toContain("verdict=FAIL");
    expect(md).not.toContain("maxStreak≤3 且 starved 为空、errors=0");
  });

  it("复审黄2：HTTP-only/--skip-store 未跑队列层时门禁文案标注未适用、不误归因 --no-fair-gate", () => {
    const base = {
      generatedAt: "2026-12-28T01:00:00.000Z", commit: "abc1234", gitDirty: false, node: process.version,
      environment: { cpuModel: "test", cpuCores: 8, totalMemMiB: 32000 },
      disclaimer: "test", http: { crossProject: { byProject: [], starvedProjects: [] }, maxConcurrent: { inFlightPeakMax: 1 } },
      queue: { enabled: false, levels: [] },
      hardRedLines: { isolationViolations: 0, duplicateSideEffects: 0, pass: true },
      verdict: "PASS", pass: true,
    };
    const mdSkip = buildMarkdown({
      ...base,
      fairnessGate: { ...evaluateQueueFairnessGate([], { enabled: false }), explicitlyDisabled: false },
    });
    expect(mdSkip).toContain("队列公平门禁未适用");
    expect(mdSkip).not.toContain("--no-fair-gate，仅观察数据");
    const mdOptOut = buildMarkdown({
      ...base,
      fairnessGate: { ...evaluateQueueFairnessGate([], { enabled: false }), explicitlyDisabled: true },
      verdict: "PASS_FAIR_GATE_DISABLED",
    });
    expect(mdOptOut).toContain("--no-fair-gate，仅观察数据");
  });

  it("子进程 --self-test 冒烟：含 worker_threads 真实 leaseNextAiTask 验证，EXIT 0", () => {
    const dshSource = process.env.DSH_SOURCE;
    expect(
      typeof dshSource === "string" && dshSource.trim().length > 0,
      "DSH_SOURCE env must be provided and point to the current DSH source checkout",
    ).toBe(true);
    const resolvedSource = resolve(dshSource as string);
    expect(existsSync(resolvedSource), `DSH_SOURCE must exist on disk: ${resolvedSource}`).toBe(true);
    expect(statSync(resolvedSource).isDirectory(), `DSH_SOURCE must be a directory: ${resolvedSource}`).toBe(true);
    expect(existsSync(join(resolvedSource, "packages")), `DSH_SOURCE must be a DSH source tree: ${resolvedSource}`).toBe(true);
    const r = spawnSync(process.execPath, ["scripts/verify-3.0-q7-concurrency.mjs", "--self-test"], {
      cwd: process.cwd(), encoding: "utf8", timeout: 120000, windowsHide: true,
      env: { ...process.env, DSH_SOURCE: resolvedSource },
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('"selfTest":"PASS"');
  }, 180000);
});
