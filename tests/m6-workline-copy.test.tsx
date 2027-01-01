// @vitest-environment jsdom
/**
 * m6 文案一致性守卫：前台用户可见文案去除「工作线」概念，统一为「分组 / 负责人」口径。
 * 底层枚举键、API 字段名、URL 与数据键（stream / streams / streamId / assign-stream）一律不改。
 * 唯一批准例外（owner IN-2026-12-31-026）：完整词组「已启动工作线加权」；仅剔除该完整词组后再判零，
 * 其余任何含「工作线」字面量（含部分词组、近似变体）一律继续拦截。
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PATROL_ROLE_ZH, PROJECT_ROLE_META, SCOPE_KIND_ZH } from "../src/client/i18n-labels.ts";
import {
  deriveRosterRowView,
  deriveSessionBinding,
  describeSeatReplacement,
  type RosterMembershipLike,
} from "../src/client/pages/projects/rosterView.ts";

const ROOT = process.cwd();
const read = (rel: string): string => readFileSync(join(ROOT, rel), "utf8");

/** owner IN-2026-12-31-026 仅批准这一个完整词组；不做文件级豁免。 */
const APPROVED_WORKLINE_PHRASE = "已启动工作线加权";
const stripApprovedWorkline = (text: string): string => text.split(APPROVED_WORKLINE_PHRASE).join("");

/** N1 新壳静态可达的 6 个文件：今晚新壳用户直接可见，必须零「工作线」。 */
const N1_REACHABLE_FILES = [
  "src/client/i18n-labels.ts",
  "src/client/native-slots/SessionContextCardSlot.tsx",
  "src/client/pages/settings/PoliciesSection.tsx",
  "src/client/pages/settings/PrefsSection.tsx",
  "src/client/surface-dsh/ContextCard.tsx",
  "src/client/surface-dsh/sample2-defaults.ts",
] as const;

/** 其余存活旧管理视图与平台说明：同样清理用户可见文案（含注释，保持源码扫描干净）。 */
const CLASSIC_PROJECT_FILES = [
  "src/client/pages/projects/rosterView.ts",
  "src/client/platform/ui-capability-manifest.ts",
  "src/client/delivery-logic/state.ts",
] as const;

const copyHits = (rel: string): readonly string[] => stripApprovedWorkline(read(rel)).match(/工作线/g) ?? [];

describe("m6 前台文案 · 去除「工作线」概念，保留底层 stream 枚举", () => {
  it("岗位与范围显示标签统一：项目经理 / 负责人 / 执行成员，指定分组", () => {
    expect(PROJECT_ROLE_META.pm?.label).toBe("项目经理");
    expect(PROJECT_ROLE_META.leader?.label).toBe("负责人");
    expect(PROJECT_ROLE_META.worker?.label).toBe("执行成员");
    expect(PATROL_ROLE_ZH.leader).toBe("负责人");
    expect(SCOPE_KIND_ZH.stream).toBe("指定分组");
    for (const meta of Object.values(PROJECT_ROLE_META)) expect(meta.label).not.toContain("工作线");
    for (const label of Object.values(SCOPE_KIND_ZH)) expect(label).not.toContain("工作线");
  });

  it("底层枚举键与数据键保持原样，只改显示中文", () => {
    expect(Object.keys(PROJECT_ROLE_META)).toEqual(["pm", "leader", "worker"]);
    expect(Object.prototype.hasOwnProperty.call(SCOPE_KIND_ZH, "stream")).toBe(true);
    const defaults = read("src/client/surface-dsh/sample2-defaults.ts");
    expect(defaults).toContain('streamId: "line_script"');
    expect(read("src/client/pages/projects/rosterView.ts")).not.toMatch(/工作线/);
  });

  it.each(N1_REACHABLE_FILES)("N1 新壳可达文件 %s 源码零「工作线」", (rel) => {
    expect(copyHits(rel), `${rel} 仍残留「工作线」`).toEqual([]);
  });

  it.each(CLASSIC_PROJECT_FILES)("经典/旧管理面文件 %s 源码零「工作线」", (rel) => {
    expect(copyHits(rel), `${rel} 仍残留「工作线」`).toEqual([]);
  });

  it("演示默认数据与关键按钮文案自然、无裸字符 + 与旧称谓", () => {
    const defaults = read("src/client/surface-dsh/sample2-defaults.ts");
    expect(defaults).toContain('streamName: "剧本分组"');
    expect(defaults).not.toContain("剧本工作线");
    // 经典项目管理页已随经典壳退役；存活的设置/文案文件继续零「工作线」。
    for (const rel of N1_REACHABLE_FILES) expect(copyHits(rel)).toEqual([]);
    const policies = read("src/client/pages/settings/PoliciesSection.tsx");
    expect(policies).toContain("PoliciesSection");
  });

  it("rosterView 角色与绑定标签输出新口径：负责人 / 已绑定：负责人", () => {
    const leader: RosterMembershipLike = {
      membershipId: "m-lead", botId: "bot-lead", botName: "视觉伙伴", role: "leader",
      streamId: "st-rd", streamName: "研发组", sessionUid: "sess-lead", hostSessionId: "host-lead",
      sessionTitle: "研发组会话", sessionStatus: "active", presetId: "super-agent-pm",
      title: "负责人", status: "active",
    };
    const view = deriveRosterRowView(leader);
    expect(view.roleLabel).toBe("负责人");
    expect(view.streamLabel).toBe("研发组");
    const binding = deriveSessionBinding("sess-lead", [leader]);
    expect(binding.roleLabel).toBe("负责人");
    expect(binding.label).toBe("已绑定：负责人 · 研发组");
    const warning = describeSeatReplacement(leader);
    
expect(warning).toContain("将替换当前负责人");
    expect(warning).not.toContain("工作线");
  });
  it("联合预合守卫：全 src/client 所有 .ts/.tsx 剔除批准词组「已启动工作线加权」后零「工作线」字面量（零文件豁免）", () => {
    const clientDir = join(process.cwd(), "src", "client");
    const offenders: string[] = [];
    const walkDir = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walkDir(full);
        else if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) {
          const content = stripApprovedWorkline(readFileSync(full, "utf8"));
          if (content.includes("工作线")) offenders.push(full);
        }
      }
    };
    walkDir(clientDir);
    expect(offenders).toEqual([]);
  });

  it("仅豁免完整批准词组「已启动工作线加权」：fieldModel 保持新口径、CommissionFields 已改「分组」，反例变体全拦截", () => {
    // 正向锚点：fieldModel 仍使用 owner 批准的新口径，剔除后源码零残留「工作线」。
    const fieldModel = read("src/client/field/fieldModel.ts");
    expect(fieldModel).toContain("已启动工作线加权");
    expect(stripApprovedWorkline(fieldModel)).not.toContain("工作线");

    // CommissionFields 搜索提示已由产品修复为「分组」，原文件即使不剔除也零「工作线」。
    const commissionFields = read("src/client/commission/CommissionFields.tsx");
    expect(commissionFields).toContain("搜索会话名称、岗位或分组");
    expect(commissionFields).not.toContain("工作线");

    // 批准完整词组剔除后零命中。
    for (const approved of ["已启动工作线加权", "已启动工作线加权 82%", "已启动工作线加权：尚未启动", "已启动工作线加权 · 尚未启动"]) {
      expect(stripApprovedWorkline(approved)).not.toContain("工作线");
    }

    // 变异反例自证：任何其它「工作线」字面量或部分/近似词组，经过同一剔除规则后仍必须被拦截。
    const forbiddenSamples = [
      "工作线负责人",
      "工作线加权",
      "已启动工作线",
      "已启动工作线加",
      "已启动工作线加权口径之外的工作线",
      "未启动工作线单独标注",
      "搜索会话名称、岗位或工作线",
      "负责工作线：研发线",
    ];
    for (const sample of forbiddenSamples) {
      expect(stripApprovedWorkline(sample), `反例应被拦截：${sample}`).toContain("工作线");
      expect(stripApprovedWorkline(sample).match(/工作线/g)?.length ?? 0).toBeGreaterThan(0);
    }
  });
});
