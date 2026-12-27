/**
 * w4-bench — 生产库只读副本演练脚本自测：比较器行为 + D5 变异自证子进程。
 */
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { compareSnapshots, summarizeCriteria } from "../scripts/w4-rehearsal-drills.mjs";

describe("w4-bench 副本演练脚本自测", () => {
  it("compareSnapshots 正常对照组：同版本同结构同行数 → ok", () => {
    const a = { userVersion: 81, integrityOk: true, schemaDigest: "abc", tableCount: 3, allTableCounts: { t1: 1, t2: 2 } };
    expect(compareSnapshots(a, { ...a }).ok).toBe(true);
  });

  it("compareSnapshots 变异自证：副本少 1 行 → 非 0 差异并判 not ok", () => {
    const a = { userVersion: 81, integrityOk: true, schemaDigest: "abc", tableCount: 3, allTableCounts: { t1: 1, t2: 2 } };
    const b = { ...a, allTableCounts: { t1: 1, t2: 1 } };
    const r = compareSnapshots(a, b);
    expect(r.ok).toBe(false);
    expect(r.problems.some((x: string) => x.startsWith("count:"))).toBe(true);
  });

  it("compareSnapshots 变异自证：user_version 不同 → not ok", () => {
    const a = { userVersion: 81, integrityOk: true, schemaDigest: "abc", tableCount: 3, allTableCounts: {} };
    expect(compareSnapshots(a, { ...a, userVersion: 80 }).ok).toBe(false);
  });

  it("summarizeCriteria 保留三判据原序号与 ok", () => {
    const r = summarizeCriteria([{ criterion: 1, ok: true, detailZh: "a" }, { criterion: 2, ok: false, detailZh: "b" }, { criterion: 3, ok: true, detailZh: "c" }]);
    expect(r.map((x: any) => [x.criterion, x.ok])).toEqual([[1, true], [2, false], [3, true]]);
  });

  it("子进程 --self-test 冒烟：真实 D5 备份+沙箱恢复基线绿、字节篡改变异必须抓到 FAIL（EXIT 0 的 self-test 证明）", () => {
    const r = spawnSync(process.execPath, ["scripts/w4-rehearsal-drills.mjs", "--self-test"], {
      cwd: process.cwd(), encoding: "utf8", timeout: 240000, windowsHide: true,
      env: { ...process.env, DSH_SOURCE: process.env.DSH_SOURCE || "I:\\app\\dsh-build\\src-0.4.0-rc.1" },
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('"selfTest":"PASS"');
    expect(r.stdout).toContain('"mutatedVerifyOk":false');
  }, 300000);
});
