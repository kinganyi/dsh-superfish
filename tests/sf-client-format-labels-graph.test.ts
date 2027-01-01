// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { resolveTsc } from "../scripts/toolchain.mjs";
import { usePolling } from "../src/client/hooks/usePolling.ts";
import {
  ANALYSIS_GROUP_ZH, ANALYSIS_PHASE_META, DELIVERY_STATUS_META, EVOLUTION_ANALYSIS_GROUP_ZH,
  EVOLUTION_ANALYSIS_PHASE_ZH, EVOLUTION_PARK_REASON_ZH, GOAL_PROPOSAL_STATUS_META, PARK_REASON_ZH,
  PATROL_DELIVERY_STATUS_ZH, PATROL_GOAL_STATUS_ZH, PATROL_KR_LIFECYCLE_META, PATROL_ROLE_ZH,
  PROJECT_MANAGE_TYPE_ZH, PROJECT_ROLE_META, PROJECT_TYPE_ZH, RISK_META, labelParkReason,
} from "../src/client/i18n-labels.ts";
import { analysisGroupLabel, analysisPhaseLabel, parkReasonLabel, riskTierLabel } from "../src/client/pages/evolution/Shared.tsx";
import { KR_LIFECYCLE_META } from "../src/client/pages/projects/krView.ts";
import {
  deliveryStatusLabel, patrolGoalRefDisplay, patrolGoalStatusLabel, roleLabel,
} from "../src/client/pages/projects/patrolView.ts";
import { cleanSummary } from "../src/client/stage-n1/knowledge/graph-text.ts";
import { errorMessage, userFacingFailure } from "../src/client/utils/errorText.ts";
import { BYTES_PER_MB, formatBytes, formatIso, formatLocalTime, tailPath } from "../src/client/utils/format.ts";

describe("shared formatting", () => {
  it("keeps ISO slices distinct from operator-local time", () => {
    const iso = "2026-12-29T23:59:57-05:00";
    expect(formatIso(iso)).toBe("2026-12-29 23:59:57");
    expect(formatIso(iso, "short")).toBe("12-29 23:59");
    expect(formatIso(" ", "time", "空")).toBe("空");
    expect(formatIso(null)).toBe("—");
    expect(formatLocalTime(iso)).toBe(new Date("2026-12-30T04:59:57Z").toLocaleString("zh-CN", { hour12: false }));
    expect(formatLocalTime(undefined)).toBe("");
    expect(formatLocalTime("无效日期")).toBe("无效日期");
  });

  it.each([
    [NaN, "0 B"], [Infinity, "0 B"], [-1, "0 B"], [0, "0 B"], [1023, "1023 B"],
    [1024, "1.0 KB"], [BYTES_PER_MB, "1.00 MB"], [2 ** 30, "1.00 GB"], [2 ** 50, "1048576.00 GB"],
  ] as const)("formats %s bytes", (bytes, label) => expect(formatBytes(bytes)).toBe(label));

  it("keeps backup precision and the missing-size placeholder local to the caller", () => {
    const options = { mbDecimals: 1, fallback: "—" } as const;
    expect(formatBytes(-1, options)).toBe("—");
    expect(formatBytes(1.5 * BYTES_PER_MB, options)).toBe("1.5 MB");
    expect(formatBytes(2 ** 30, options)).toBe("1.00 GB");
  });

  it("shortens Windows, UNC and mixed paths without changing short probe commands", () => {
    expect(tailPath("C:\\tools\\node\\node.exe")).toBe("node/node.exe");
    expect(tailPath("\\\\server\\share\\bin\\tool", 3, true)).toBe("…/share/bin/tool");
    expect(tailPath("C:\\bin\\tool", 3, true)).toBe("C:\\bin\\tool");
    expect(tailPath("/long/".repeat(500) + "folder\\file/", 2, true)).toBe("…/folder/file");
    expect(tailPath("file", 0)).toBe("—");
    for (const path of [null, undefined, "", "///", 42]) expect(tailPath(path)).toBe("—");
  });
});

describe("canonical display vocabulary", () => {
  it("keeps the evolution surface on its pre-dedupe wording without exposing diagnostics", () => {
    for (const [kind, label] of Object.entries(EVOLUTION_ANALYSIS_GROUP_ZH)) expect(analysisGroupLabel(kind)).toBe(label);
    for (const [phase, label] of Object.entries(EVOLUTION_ANALYSIS_PHASE_ZH)) expect(analysisPhaseLabel(phase)).toBe(label);
    for (const [tier, meta] of Object.entries(RISK_META)) expect(riskTierLabel(tier)).toBe(meta.label);
    expect(analysisGroupLabel("vault_analysis")).toBe("知识库分析");
    expect(analysisPhaseLabel("reporting")).toBe("汇总中");
    for (const [code, label] of Object.entries(EVOLUTION_PARK_REASON_ZH)) {
      expect(parkReasonLabel(code)).toBe(label);
      expect(parkReasonLabel(` ${code}:internal:detail `)).toBe(label);
    }
    expect(parkReasonLabel(null)).toBe("");
    expect(parkReasonLabel("constructor:internal")).toBe("任务已暂停，稍后继续");
    expect(analysisGroupLabel("constructor")).toBe("分析任务");
    expect(analysisPhaseLabel("unknown")).toBe("处理中");
    expect(riskTierLabel("unknown")).toBe("待评估");

    // The shared canonical tables keep serving their other surfaces unchanged.
    expect(ANALYSIS_GROUP_ZH.vault_analysis).toBe("知识库分析组");
    expect(ANALYSIS_PHASE_META.reporting!.label).toBe("保存结果中");
    for (const [code, label] of Object.entries(PARK_REASON_ZH)) {
      expect(labelParkReason(code)).toBe(label);
      expect(labelParkReason(` ${code}:internal:detail `)).toBe(label);
    }
    expect(labelParkReason(null)).toBe("");
    expect(labelParkReason("constructor:internal")).toBe("任务已暂停，稍后继续");
  });

  it("keeps the patrol surface on its pre-dedupe wording and KR badge tones", () => {
    for (const [code, label] of Object.entries(PATROL_DELIVERY_STATUS_ZH)) expect(deliveryStatusLabel(code)).toBe(label);
    for (const [code, label] of Object.entries(PATROL_GOAL_STATUS_ZH)) expect(patrolGoalStatusLabel(code)).toBe(label);
    expect(roleLabel("leader")).toBe(PATROL_ROLE_ZH.leader);
    expect(roleLabel("leader")).toBe("负责人");
    expect(roleLabel("pm")).toBe("项目经理");
    expect(roleLabel(null)).toBe("未指派");
    expect(deliveryStatusLabel("skipped")).toBe("已跳过");
    expect(deliveryStatusLabel("unavailable")).toBe("unavailable");
    expect(deliveryStatusLabel(null)).toBe("暂无发送状态");
    expect(patrolGoalStatusLabel("active")).toBe("推进中");
    expect(patrolGoalStatusLabel("proposed")).toBe("草案待认可");
    expect(patrolGoalStatusLabel("future")).toBe("future");

    const baseRef = {
      kind: "key_result" as const, id: "ref-1", title: "关键成果一",
      proposalId: null, krId: "ref-1",
    };
    expect(patrolGoalRefDisplay({ ...baseRef, refType: "kr", status: "active", lifecycle: "active" }))
      .toMatchObject({ badge: "关键成果 · 推进中", badgeTone: "ok", stateLabel: "推进中" });
    expect(patrolGoalRefDisplay({ ...baseRef, refType: "kr_proposal", status: "proposed", lifecycle: null }))
      .toMatchObject({ badge: "目标草案 · 待你认可", badgeTone: "accent", stateLabel: "待你认可" });
    expect(patrolGoalRefDisplay({ ...baseRef, refType: "kr_proposal", status: "approved", lifecycle: null }))
      .toMatchObject({ badge: "目标草案 · 已认可", badgeTone: "ok", stateLabel: "已认可" });
    expect(PATROL_KR_LIFECYCLE_META.active).toMatchObject({ badge: "关键成果 · 推进中", tone: "ok" });

    // Shared tables keep the canonical wording for their other callers.
    expect(DELIVERY_STATUS_META.skipped!.label).toBe("已暂停");
    expect(DELIVERY_STATUS_META.unavailable!.label).toBe("未送达");
    expect(GOAL_PROPOSAL_STATUS_META.proposed!.label).toBe("待确认");
    expect(PROJECT_ROLE_META.leader!.label).toBe("负责人");
    expect(KR_LIFECYCLE_META.active!.label).toBe("待交付");
    expect(KR_LIFECYCLE_META.active!.tone).toBe("accent");
  });

  it("keeps the project-manage drawer type picker on its pre-dedupe wording", () => {
    expect(PROJECT_MANAGE_TYPE_ZH).toMatchObject({
      code: "软件研发", content: "内容创作", ops: "运营运维", mixed: "混合协同",
    });
    expect(PROJECT_TYPE_ZH).toMatchObject({ ops: "运营推进", mixed: "综合项目" });
  });
});

describe("user-facing errors", () => {
  const fallback = "加载失败";
  it("removes the transport prefix and limits business details to 160 characters", () => {
    expect(errorMessage(null, fallback)).toBe(fallback);
    expect(userFacingFailure(new Error("请求失败：  已归档  "), fallback)).toBe("加载失败：已归档");
    expect(userFacingFailure(new Error("字".repeat(170)), fallback)).toBe(`加载失败：${"字".repeat(160)}`);
  });
  it("drops raw strings, traces, identifiers, URLs and technical errors", () => {
    for (const detail of ["", "Failed to fetch", "未知 sessionUid", "查找 OWNER", "您好", "错误 https://example.org", "错误\n堆栈"]) {
      expect(userFacingFailure(new Error(detail), fallback)).toBe(fallback);
    }
    expect(userFacingFailure("字符串", fallback)).toBe(fallback);
  });
});

describe("graph previews", () => {
  it("removes frontmatter, markup and duplicate titles", () => {
    expect(cleanSummary("---\r\ntags: [一, 二]\r\n---\r\n# 标题\n**正文** <b>说明</b>", "标题")).toBe("正文 说明");
    expect(cleanSummary("![图片](a.png) [链接](b) [[页面|别名]] [[条目]]")).toBe("图片 链接 别名 条目");
    expect(cleanSummary("![未完")).toBe("未完");
    expect(cleanSummary("")).toBe("");
  });

  it("has no runtime edge back to Graph, including re-exports", () => {
    // Inspect emitted imports so type-only references cannot create spurious cycles.
    const ts = createRequire(resolveTsc()!.entry)("typescript");
    const imports = (source: string) => {
      const { outputText } = ts.transpileModule(source, {
        fileName: "view.tsx",
        compilerOptions: { module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.ReactJSX, verbatimModuleSyntax: true },
      });
      return ts.preProcessFile(outputText, true, true).importedFiles.map(({ fileName }: { fileName: string }) => fileName);
    };
    const edges = (name: string) => imports(readFileSync(join("src/client/stage-n1/knowledge", name), "utf8"));
    expect(imports('import type { T } from "./Graph.tsx";')).toEqual([]);
    expect(imports('export { cleanSummary } from "./Graph.tsx";')).toContain("./Graph.tsx");
    expect(edges("Graph.tsx")).toEqual(expect.arrayContaining(["./GraphNodeDetailModal.tsx", "./graph-text.ts"]));
    const modal = edges("GraphNodeDetailModal.tsx");
    expect(modal).toContain("./graph-text.ts");
    expect(modal).not.toContainEqual(expect.stringMatching(/(?:^|\/)Graph(?:\.[jt]sx?)?$/i));
    expect(edges("graph-text.ts")).toEqual([]);
  });
});

it("serializes polling, resumes immediately when visible and stops on unmount", async () => {
  vi.useFakeTimers();
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  const pending = Promise.withResolvers<void>();
  const task = vi.fn().mockReturnValueOnce(pending.promise);
  const { unmount } = renderHook(() => usePolling(task, { enabled: true, intervalMs: 15_000 }));
  try {
    await vi.advanceTimersByTimeAsync(15_000);
    expect(task).not.toHaveBeenCalled();
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(task).toHaveBeenCalledTimes(1);
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(task).toHaveBeenCalledTimes(1);
    pending.resolve();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(task).toHaveBeenCalledTimes(2);
    unmount();
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(task).toHaveBeenCalledTimes(2);
  } finally {
    hidden.mockRestore();
    vi.useRealTimers();
  }
});
