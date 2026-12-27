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

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = "scripts/verify-3.0-ui-capabilities.mjs";

function runGate(...args: string[]) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { cwd: ROOT, encoding: "utf8", timeout: 60_000 });
}

const EXPECTED_IDS = [
  ...Array.from({ length: 36 }, (_, index) => `M${String(index + 1).padStart(2, "0")}`),
  ...Array.from({ length: 20 }, (_, index) => `C${String(index + 1).padStart(2, "0")}`),
];

describe("UI_CAPABILITY_MANIFEST · 56 项完整性", () => {
  it("恰好 56 条：M01–M36 连续 36 条 + C01–C20 全 20 条，无重复无缺号", () => {
    expect(UI_CAPABILITY_MANIFEST).toHaveLength(56);
    expect(UI_CAPABILITY_MANIFEST.map((entry) => entry.id)).toEqual(EXPECTED_IDS);
    expect(new Set(UI_CAPABILITY_MANIFEST.map((entry) => entry.id)).size).toBe(56);
    expect(M_CAPABILITY_MANIFEST).toHaveLength(36);
    expect(C_CAPABILITY_MANIFEST).toHaveLength(20);
  });

  it("每条必填字段齐全且非空：id/domain/titleZh/capIds/containers/targetNote", () => {
    for (const entry of UI_CAPABILITY_MANIFEST) {
      expect(entry.id.length).toBeGreaterThan(0);
      expect(entry.domain.length).toBeGreaterThan(0);
      expect(entry.titleZh.trim().length).toBeGreaterThan(2);
      expect(entry.targetNote.trim().length).toBeGreaterThan(2);
      expect(Array.isArray(entry.capIds)).toBe(true);
      expect(entry.capIds.length).toBeGreaterThan(0);
      expect(new Set(entry.capIds).size).toBe(entry.capIds.length);
      expect(entry.containers.length).toBeGreaterThan(0);
    }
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
    expect(c12?.capIds).toHaveLength(36);
    expect(new Set(c12?.capIds)).toEqual(new Set(M_CAPABILITY_MANIFEST.flatMap((entry) => entry.capIds)));
  });

  it("ALL_DATA_SF_CAP_IDS 是扁平去重后的完整白名单（83 个）", () => {
    const flat = UI_CAPABILITY_MANIFEST.flatMap((entry) => entry.capIds);
    const unique = [...new Set(flat)];
    expect(ALL_DATA_SF_CAP_IDS).toEqual(unique);
    expect(new Set(ALL_DATA_SF_CAP_IDS).size).toBe(ALL_DATA_SF_CAP_IDS.length);
    expect(ALL_DATA_SF_CAP_IDS.length).toBe(83);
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
  it("默认模式 EXIT 0：清单完整 + 无未登记 data-sf-cap，并如实打印覆盖率", () => {
    const result = runGate();
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("[manifest] PASS");
    expect(result.stdout).toContain("[coverage] 已挂 0 / 应挂 83 个（0.0%）");
    expect(result.stdout).toContain("[gate] PASS（默认模式）");
  });

  it("--self-test 变异自证 EXIT 0，打印 [self-test] PASS", () => {
    const result = runGate("--self-test");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("[self-test] 1.");
    expect(result.stdout).toContain("[self-test] 2.");
    expect(result.stdout).toContain("[self-test] 3.");
    expect(result.stdout).toContain("[self-test] PASS");
  });

  it("--strict 当前未铺满如实变红（EXIT 1）并列出缺失 data-sf-cap", () => {
    const result = runGate("--strict");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("[strict] FAIL 缺失");
    expect(result.stderr).toContain("library.m01.dual-graph-home");
  });
});
