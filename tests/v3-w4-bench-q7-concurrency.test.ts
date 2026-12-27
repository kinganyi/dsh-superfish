/**
 * w4-bench — Q7 高并发基线脚本自测（纯逻辑 + 变异自证 + 子进程 --self-test 冒烟）。
 * 不触正式库，不启动宿主；runQueueLevel 的 worker_threads 冒烟在 --self-test 内做（临时目录）。
 */
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import {
  evaluateClaimIntegrity, computeFairness, summarize, parseLevels,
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

  it("子进程 --self-test 冒烟：含 worker_threads 真实 leaseNextAiTask 验证，EXIT 0", () => {
    const r = spawnSync(process.execPath, ["scripts/verify-3.0-q7-concurrency.mjs", "--self-test"], {
      cwd: process.cwd(), encoding: "utf8", timeout: 120000, windowsHide: true,
      env: { ...process.env, DSH_SOURCE: process.env.DSH_SOURCE || "I:\\app\\dsh-build\\src-0.4.0-rc.1" },
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('"selfTest":"PASS"');
  }, 180000);
});
