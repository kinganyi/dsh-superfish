import { describe, expect, it } from "vitest";
import {
  buildScorecard,
  computeStepDiff,
  formatCaseInput,
  formatMetricValue,
  pickCandidateRevision,
  pickLiveRevision,
  proposalLinkedFunctionId,
  readObserved,
  readSuccessRatePercent,
  summarizeStepDiff,
  type GrowthRevisionLike,
} from "../src/client/home/growth/growthModel.ts";

const liveRev: GrowthRevisionLike = {
  revisionId: "rev3",
  revision: 3,
  status: "published",
  steps: [
    { title: "先看需求", instruction: "读取客户需求", acceptance: "需求清楚", evidenceRequired: false },
    { title: "给配色", instruction: "直接报色号", acceptance: "给出一个色号", evidenceRequired: false },
  ],
  observedJson: { samples: 10, successCount: 6, failureCount: 4 },
  utilityJson: { score: 0.52, successRate: 0.6, samples: 10 },
};

const betterCandidate: GrowthRevisionLike = {
  revisionId: "rev4",
  revision: 4,
  status: "draft",
  steps: [
    { title: "先看需求", instruction: "读取客户需求与用途", acceptance: "需求清楚", evidenceRequired: false },
    { title: "给配色", instruction: "直接报色号", acceptance: "给出一个色号", evidenceRequired: false },
    { title: "给配色", instruction: "给出两套配色并说明适用场景", acceptance: "两套方案", evidenceRequired: true },
  ],
  observedJson: { samples: 10, successCount: 8, failureCount: 2 },
  utilityJson: { score: 0.71, successRate: 0.8, samples: 10 },
};

describe("growthModel · computeStepDiff / summarizeStepDiff", () => {
  it("pairs steps by ordinal, reports changed fields plus added / removed steps", () => {
    const diff = computeStepDiff(liveRev.steps, betterCandidate.steps);
    expect(diff.map((entry) => entry.kind)).toEqual(["changed", "unchanged", "added"]);
    expect(diff[0]!.changedFields).toEqual(["instruction"]);
    expect(diff[1]!.changedFields).toEqual([]);
    expect(diff[2]!.after?.title).toBe("给配色");
    const lines = summarizeStepDiff(diff);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("第 1 步「先看需求」调整了做法说明");
    expect(lines[1]).toBe("新增第 3 步：给配色");

    const removed = computeStepDiff(betterCandidate.steps, liveRev.steps);
    expect(removed.map((entry) => entry.kind)).toEqual(["changed", "unchanged", "removed"]);
    expect(summarizeStepDiff(removed)[1]).toBe("删去第 3 步：给配色");
  });

  it("reports an empty summary for identical steps and handles null inputs", () => {
    expect(summarizeStepDiff(computeStepDiff(liveRev.steps, liveRev.steps))).toEqual([]);
    expect(computeStepDiff(null, undefined)).toEqual([]);
  });
});

describe("growthModel · revision picking", () => {
  it("picks live by currentRevisionId and never treats a published revision as candidate", () => {
    const revisions: GrowthRevisionLike[] = [
      { revisionId: "r2", revision: 2, status: "superseded" },
      { ...liveRev },
      { revisionId: "r5", revision: 5, status: "proposed" },
      { revisionId: "r4", revision: 4, status: "draft" },
    ];
    expect(pickLiveRevision(revisions, "rev3")?.revisionId).toBe("rev3");
    expect(pickCandidateRevision(revisions, "rev3")?.revisionId).toBe("r5");
    // No draft/proposed/admitted revision → null (never fall back to the live version).
    expect(pickCandidateRevision([{ ...liveRev }], "rev3")).toBeNull();
    expect(pickLiveRevision([{ ...liveRev }], "missing")?.revisionId).toBe("rev3");
  });
});

describe("growthModel · observed / utility / scorecard", () => {
  it("reads observed summaries and ignores empty records", () => {
    expect(readObserved(null)).toBeNull();
    expect(readObserved({ observedJson: {} })).toBeNull();
    expect(readObserved({ observedJson: { samples: 0, successCount: 0, failureCount: 0 } })).toBeNull();
    const observed = readObserved({
      observedJson: {
        samples: 3,
        successCount: 2,
        failureCount: 1,
        lastObservedAt: "2026-12-30T01:00:00Z",
        lastOutcomes: [{ at: "2026-12-30T01:00:00Z", success: false, note: "漏问用途" }, { at: "x", success: true }],
      },
    });
    expect(observed).toMatchObject({ samples: 3, successCount: 2, failureCount: 1, lastObservedAt: "2026-12-30T01:00:00Z" });
    expect(observed?.lastOutcomes[0]).toEqual({ at: "2026-12-30T01:00:00Z", success: false, note: "漏问用途" });
  });

  it("computes a passing scorecard with improvement and no downgrade", () => {
    const card = buildScorecard(liveRev, betterCandidate);
    expect(card.hasData).toBe(true);
    expect(card.rows).toHaveLength(2);
    expect(card.rows.find((row) => row.key === "successRate")).toMatchObject({
      before: 60, after: 80, direction: "better", unit: "percent",
    });
    expect(card.rows.find((row) => row.key === "utilityScore")).toMatchObject({
      before: 0.52, after: 0.71, direction: "better", unit: "score",
    });
    expect(card.degraded).toEqual([]);
    expect(card.improved).toHaveLength(2);
  });

  it("flags real downgrade when the candidate success rate drops below live", () => {
    const worse: GrowthRevisionLike = {
      ...betterCandidate,
      observedJson: { samples: 20, successCount: 8, failureCount: 12 },
      utilityJson: { score: 0.38, successRate: 0.4, samples: 20 },
    };
    const card = buildScorecard(liveRev, worse);
    expect(card.degraded.map((row) => row.key)).toEqual(["successRate", "utilityScore"]);
    expect(card.improved).toEqual([]);
    expect(readSuccessRatePercent(worse)).toBe(40);
  });

  it("does not invent numbers when a side has no data and reports notes honestly", () => {
    const card = buildScorecard(liveRev, null);
    expect(card.rows).toEqual([]);
    expect(card.hasData).toBe(false);
    expect(card.degraded).toEqual([]);
    expect(card.notes).toContain("一次通过率：候选版暂无该项数据");
    const noData = buildScorecard(null, null);
    expect(noData.rows).toEqual([]);
    expect(noData.notes).toContain("一次通过率：暂无该项数据");
    expect(noData.notes.join(" ")).not.toMatch(/\d+%/);
    // utility score null (insufficient samples) never becomes 0
    const small = buildScorecard(
      { utilityJson: { score: null, successRate: null, samples: 2 } },
      { utilityJson: { score: null, successRate: null, samples: 2 } },
    );
    expect(small.rows).toEqual([]);
    expect(small.notes.join(" ")).toContain("样本不足");
  });

  it("formats metric values and case inputs for people", () => {
    expect(formatMetricValue(60, "percent")).toBe("60%");
    expect(formatMetricValue(61.5, "percent")).toBe("61.5%");
    // UtilityScore.score is a 0–1 decimal from the backend: keep two decimals so 0.72 vs 0.69
    // (and 0.66 vs 0.71) never collapse into the same display value.
    expect(formatMetricValue(0.7, "score")).toBe("0.70");
    expect(formatMetricValue(0.72, "score")).toBe("0.72");
    expect(formatMetricValue(0.69, "score")).toBe("0.69");
    expect(formatMetricValue(0.66, "score")).toBe("0.66");
    expect(formatMetricValue(0.71, "score")).toBe("0.71");
    expect(formatMetricValue(0.72, "score")).not.toBe(formatMetricValue(0.69, "score"));
    expect(formatMetricValue(72.25, "score")).toBe("72.25");
    expect(formatCaseInput({ text: "更亮的蓝" })).toBe("更亮的蓝");
    expect(formatCaseInput({ scene: "客户临时改交期", ask: "先问清影响" })).toContain("scene：客户临时改交期");
    expect(formatCaseInput({})).toBe("");
  });
});

describe("growthModel · proposalLinkedFunctionId reads only the real backend fields", () => {
  it("reads storyCard.provenanceId when storyCard.provenanceKind is function (buildHumanStoryCard L551-552)", () => {
    const p = {
      proposalId: "adm_1",
      scopeId: "配色",
      kind: "rule",
      title: "t",
      body: "b",
      storyCard: { provenanceKind: "function", provenanceId: "fn-copy", proposedTitle: "t", proposedBody: "b" },
    };
    expect(proposalLinkedFunctionId(p)).toBe("fn-copy");
  });

  it("returns empty for admission/memory/vault_doc story cards even if a stray functionId-like key exists", () => {
    expect(proposalLinkedFunctionId({
      storyCard: { provenanceKind: "admission", provenanceId: "adm_1" },
    })).toBe("");
    expect(proposalLinkedFunctionId({
      storyCard: { provenanceKind: "memory", provenanceId: "mem_1" },
      functionId: "fn-not-real",
    })).toBe("");
    expect(proposalLinkedFunctionId(null)).toBe("");
  });

  it("trims provenanceId and treats an empty/whitespace id as no linked function", () => {
    expect(proposalLinkedFunctionId({ storyCard: { provenanceKind: "function", provenanceId: "  fn-copy  " } })).toBe("fn-copy");
    expect(proposalLinkedFunctionId({ storyCard: { provenanceKind: "function", provenanceId: "   " } })).toBe("");
    expect(proposalLinkedFunctionId({ storyCard: { provenanceKind: "function" } })).toBe("");
  });
});
