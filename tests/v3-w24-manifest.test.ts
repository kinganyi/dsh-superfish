import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  ALL_DATA_SF_CAP_IDS,
  C_CAPABILITY_MANIFEST,
  M_CAPABILITY_MANIFEST,
  UI_CAPABILITY_MANIFEST,
  getCapabilityByCapId,
  getCapabilityById,
  getCapabilityIdsForEntry,
} from "../src/client/platform/ui-capability-manifest.ts";
import { EXPECTED_IDS as GATE_EXPECTED_IDS, evaluateCapabilityGate } from "../scripts/verify-3.0-ui-capabilities.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = "scripts/verify-3.0-ui-capabilities.mjs";

function runGate(...args: string[]) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { cwd: ROOT, encoding: "utf8", timeout: 60_000 });
}

const EXPECTED_IDS: readonly string[] = GATE_EXPECTED_IDS;

describe("UI_CAPABILITY_MANIFEST 完整性（数量由门禁清单动态推导）", () => {
  it("编号序列与门禁 EXPECTED_IDS 完全一致，M/C 各自连续无重复且分片拼回全量", () => {
    const ids = UI_CAPABILITY_MANIFEST.map((entry) => entry.id);
    expect(UI_CAPABILITY_MANIFEST).toHaveLength(EXPECTED_IDS.length);
    expect(ids).toEqual(EXPECTED_IDS);
    expect(new Set(ids).size).toBe(EXPECTED_IDS.length);
    const mIds = ids.filter((id) => id.startsWith("M"));
    const cIds = ids.filter((id) => id.startsWith("C"));
    const pad2 = (n: number): string => String(n).padStart(2, "0");
    expect(mIds).toEqual(Array.from({ length: mIds.length }, (_, i) => `M${pad2(i + 1)}`));
    expect(cIds).toEqual(Array.from({ length: cIds.length }, (_, i) => `C${pad2(i + 1)}`));
    expect(M_CAPABILITY_MANIFEST.map((entry) => entry.id)).toEqual(mIds);
    expect(C_CAPABILITY_MANIFEST.map((entry) => entry.id)).toEqual(cIds);
    expect(M_CAPABILITY_MANIFEST.length + C_CAPABILITY_MANIFEST.length).toBe(UI_CAPABILITY_MANIFEST.length);
  });

  it("每条必填字段齐全且非空：id/domain/titleZh/capIds/containers/targetNote", () => {
    for (const entry of UI_CAPABILITY_MANIFEST) {
      expect(entry.id.length).toBeGreaterThan(0);
      expect(entry.domain.length).toBeGreaterThan(0);
      expect(entry.titleZh.trim().length).toBeGreaterThan(2);
      expect(entry.targetNote.trim().length).toBeGreaterThan(2);
      expect(Array.isArray(entry.capIds)).toBe(true);
      if (entry.retiredByOwner === true) {
        expect(entry.capIds, `${entry.id} 已由 owner 拍板退役，应无在用能力标识`).toHaveLength(0);
      } else {
        expect(entry.capIds.length, `${entry.id} 未声明退役，capIds 不能为空`).toBeGreaterThan(0);
      }
      expect(new Set(entry.capIds).size).toBe(entry.capIds.length);
      expect(entry.containers.length).toBeGreaterThan(0);
    }
  });

  it("M09 / M26 按 owner 2026-12-28 拍板（IN-029 / IN-032）标记 retiredByOwner 且退出在用能力白名单", () => {
    expect(UI_CAPABILITY_MANIFEST.filter((entry) => entry.retiredByOwner === true).map((entry) => entry.id)).toEqual(["M09", "M26"]);
    expect(getCapabilityById("M09")?.capIds).toEqual([]);
    expect(getCapabilityById("M09")?.retiredByOwner).toBe(true);
    expect(getCapabilityById("M26")?.capIds).toEqual([]);
    expect(getCapabilityById("M26")?.retiredByOwner).toBe(true);
    expect(getCapabilityById("M09")?.targetNote).toContain("owner 2026-12-28");
    expect(getCapabilityById("M26")?.targetNote).toContain("owner 2026-12-28");
  });

  it("M 标题取自 D7.5 真值（抽查）", () => {
    expect(getCapabilityById("M01")?.titleZh).toBe("双图谱作为书房全景主视图与左右对称布局");
    expect(getCapabilityById("M06")?.titleZh).toBe("Leaf 选中叶摘要卡（读原文/看来历/空态查阅）");
    expect(getCapabilityById("M18")?.titleZh).toBe("真实批量导入 Ingest（含目录/拖拽）");
    expect(getCapabilityById("M36")?.titleZh).toBe("单篇与批量导出（ZIP / CSV 防公式注入）");
    expect(getCapabilityById("M36")?.targetNote).toContain("CSV");
  });

  it("C01–C20 的 capIds 逐项与 §8.2 表格一致（多 ID 行一个不落）", () => {
    const expected: Record<string, string[]> = {
      C01: ["proj.create", "proj.edit", "proj.archive"],
      C02: ["proj.root.manage"],
      C03: ["proj.stream.manage"],
      C04: ["proj.session.attribution"],
      C05: ["roster.assign", "roster.retire"],
      C06: ["steering.send", "steering.upload"],
      C07: ["steering.hop.unblock"],
      C08: ["ticket.answer"],
      C09: ["kr.propose", "kr.approve", "kr.revise", "kr.retire"],
      C10: ["delivery.submit", "delivery.accept", "delivery.reject", "delivery.withdraw", "delivery.reverify"],
      C11: ["proj.library.open", "proj.library.manage"],
      C13: ["bot.create.advanced", "bot.profile.edit"],
      C14: ["fn.mount", "fn.revision.edit", "fn.publish", "fn.rollback"],
      C15: ["bot.policy.edit", "bot.writer.takeover"],
      C16: ["evo.adopt", "evo.edit_adopt", "evo.reject", "evo.snooze", "evo.delegate"],
      C17: ["ai.task.unpark"],
      C18: ["settings.model.budget"],
      C19: ["storage.tiering", "corpus.sources", "corpus.tokens", "corpus.access_log"],
      C20: ["policies.manage", "audits.view", "prefs.edit", "health.view", "about.view"],
    };
    for (const [id, caps] of Object.entries(expected)) {
      expect(getCapabilityById(id)?.capIds).toEqual(caps);
    }
    const c12 = getCapabilityById("C12");
    expect(c12?.capIds).toHaveLength(new Set(M_CAPABILITY_MANIFEST.flatMap((entry) => entry.capIds)).size);
    expect(new Set(c12?.capIds)).toEqual(new Set(M_CAPABILITY_MANIFEST.flatMap((entry) => entry.capIds)));
    expect(c12?.capIds).not.toContain("library.m09.source-bridges");
    expect(c12?.capIds).not.toContain("library.m26.stale-check");
  });

  it("ALL_DATA_SF_CAP_IDS 是扁平去重后的完整白名单（剔除 owner 退役条目，总数动态推导）", () => {
    const flat = UI_CAPABILITY_MANIFEST.flatMap((entry) => entry.capIds);
    const unique = [...new Set(flat)];
    expect(ALL_DATA_SF_CAP_IDS).toEqual(unique);
    expect(new Set(ALL_DATA_SF_CAP_IDS).size).toBe(ALL_DATA_SF_CAP_IDS.length);
    const expectedLiveIds = [
      ...new Set(UI_CAPABILITY_MANIFEST.filter((entry) => entry.retiredByOwner !== true).flatMap((entry) => entry.capIds)),
    ];
    expect(expectedLiveIds.length).toBeGreaterThan(0);
    expect([...ALL_DATA_SF_CAP_IDS].sort()).toEqual([...expectedLiveIds].sort());
    expect(ALL_DATA_SF_CAP_IDS.length).toBe(expectedLiveIds.length);
    expect(ALL_DATA_SF_CAP_IDS).not.toContain("library.m09.source-bridges");
    expect(ALL_DATA_SF_CAP_IDS).not.toContain("library.m26.stale-check");
    expect(ALL_DATA_SF_CAP_IDS).toContain("proj.create");
    expect(ALL_DATA_SF_CAP_IDS).toContain("delivery.reverify");
    expect(ALL_DATA_SF_CAP_IDS).toContain("library.m01.dual-graph-home");
  });

  it("辅助查询函数：getCapabilityById / getCapabilityByCapId / getCapabilityIdsForEntry", () => {
    expect(getCapabilityById("M01")?.id).toBe("M01");
    expect(getCapabilityById("m01")?.id).toBe("M01");
    expect(getCapabilityById("NOPE")).toBeUndefined();
    expect(getCapabilityByCapId("proj.create")?.id).toBe("C01");
    expect(getCapabilityByCapId("library.m01.dual-graph-home")?.id).toBe("M01");
    expect(getCapabilityIdsForEntry("M01")).toEqual(["library.m01.dual-graph-home"]);
  });
});

describe("verify-3.0-ui-capabilities.mjs 门禁实跑（spawnSync 真实退出码）", () => {
  it("默认模式 EXIT 0：清单完整 + 无未登记 data-sf-cap，覆盖率 100% 且打印与动态推导一致", () => {
    const result = runGate();
    const gate = evaluateCapabilityGate(UI_CAPABILITY_MANIFEST, join(ROOT, "src/client"), false);
    expect(result.status).toBe(0);
    expect(gate.ok).toBe(true);
    expect(gate.unregistered).toEqual([]);
    expect(gate.missing).toEqual([]);
    expect(gate.covered).toBe(gate.total);
    expect(gate.total).toBe(ALL_DATA_SF_CAP_IDS.length);
    expect(gate.total).toBeGreaterThan(0);
    const pct = ((gate.covered / gate.total) * 100).toFixed(1);
    expect(result.stdout).toContain("[manifest] PASS");
    expect(result.stdout).toContain(`[coverage] 已挂 ${gate.covered} / 应挂 ${gate.total} 个（${pct}%）`);
    expect(result.stdout).toContain("[gate] PASS（默认模式）");
  });

  it("--self-test 变异自证 EXIT 0，打印 [self-test] PASS", () => {
    const result = runGate("--self-test");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("[self-test] 1.");
    expect(result.stdout).toContain("[self-test] 1b.");
    expect(result.stdout).toContain("[self-test] 1c.");
    expect(result.stdout).toContain("[self-test] 2.");
    expect(result.stdout).toContain("[self-test] 3.");
    expect(result.stdout).toContain("[self-test] PASS");
  });

  it("--strict 全仓在用能力 100% 铺满（动态计数 EXIT 0）", () => {
    const result = runGate("--strict");
    const strictGate = evaluateCapabilityGate(UI_CAPABILITY_MANIFEST, join(ROOT, "src/client"), true);
    expect(strictGate.missing).toEqual([]);
    expect(strictGate.covered).toBe(strictGate.total);
    expect(strictGate.total).toBe(ALL_DATA_SF_CAP_IDS.length);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`[strict] PASS：${strictGate.total}/${strictGate.total} 已挂`);
    expect(result.stdout).toContain("[gate] PASS（严格模式）");
  });
});
