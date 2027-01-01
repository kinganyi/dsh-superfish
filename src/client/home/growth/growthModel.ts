/**
 * 「她的成长」进化奇观纯函数模型（零 React / 零 DOM 依赖，可确定性单测）。
 *
 * 覆盖：
 * - 新旧步骤逐项对照 `computeStepDiff` / `summarizeStepDiff`（后端 `steps` 没有跨版本稳定 id，
 *   修订时整表重建，因此按顺序（ordinal）对齐后比较 title/instruction/acceptance/evidenceRequired）；
 * - 旧版/候选修订挑选 `pickLiveRevision` / `pickCandidateRevision`（无候选修订绝不拿线上冒充）；
 * - 真实对账数据读取 `readObserved` / `readUtility` / `buildScorecard`（记分卡只来自
 *   `observedJson` / `utilityJson`，样本不足不编数值，退化项如实标出）。
 */

export type GrowthRevisionStatus =
  | "draft"
  | "proposed"
  | "admitted"
  | "published"
  | "superseded"
  | "rolled_back"
  | "rejected"
  | "withdrawn"
  | string;

export interface GrowthStepLike {
  readonly title?: string;
  readonly instruction?: string;
  readonly acceptance?: string;
  readonly evidenceRequired?: boolean;
  readonly ordinal?: number;
}

export interface GrowthRevisionLike {
  readonly revisionId?: string;
  readonly revision?: number;
  readonly status?: GrowthRevisionStatus;
  readonly body?: string;
  readonly steps?: readonly GrowthStepLike[];
  readonly supportsSteps?: boolean;
  readonly observedJson?: Readonly<Record<string, unknown>> | null;
  readonly utilityJson?: Readonly<Record<string, unknown>> | null;
  readonly gatesJson?: Readonly<Record<string, unknown>> | null;
  readonly predictionJson?: Readonly<Record<string, unknown>> | null;
  readonly publishedAt?: string | null;
  readonly decidedAt?: string | null;
  readonly createdAt?: string;
  readonly whyChange?: string | null;
  readonly rootCause?: string | null;
}

export type StepChangedField = "title" | "instruction" | "acceptance" | "evidenceRequired";

export const STEP_FIELD_LABELS: Readonly<Record<StepChangedField, string>> = {
  title: "标题",
  instruction: "做法说明",
  acceptance: "验收标准",
  evidenceRequired: "证据要求",
};

export type StepDiffKind = "added" | "removed" | "changed" | "unchanged";

export interface StepDiffEntry {
  readonly kind: StepDiffKind;
  /** 0-based position in the new list, or in the old list for a removed step. */
  readonly index: number;
  readonly before: GrowthStepLike | null;
  readonly after: GrowthStepLike | null;
  readonly changedFields: readonly StepChangedField[];
}

function textOf(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** 一步的人话名字：标题优先，缺省时退到做法说明首句，仍无则「未命名步骤」。 */
export function stepLabel(step: GrowthStepLike | null | undefined): string {
  const title = textOf(step?.title);
  if (title) return title;
  const instruction = textOf(step?.instruction).split(/\r?\n/)[0] ?? "";
  if (instruction) return instruction.length > 24 ? `${instruction.slice(0, 24)}…` : instruction;
  return "未命名步骤";
}

/**
 * 按顺序（ordinal）对齐新旧步骤并逐字段比较：
 * - 同一位置两版都有：比较 title / instruction / acceptance / evidenceRequired → changed / unchanged；
 * - 新版多出的位置 → added；旧版多出的位置 → removed。
 */
export function computeStepDiff(
  oldSteps: readonly GrowthStepLike[] | null | undefined,
  newSteps: readonly GrowthStepLike[] | null | undefined,
): readonly StepDiffEntry[] {
  const before = oldSteps ?? [];
  const after = newSteps ?? [];
  const out: StepDiffEntry[] = [];
  const max = Math.max(before.length, after.length);
  for (let index = 0; index < max; index += 1) {
    const b = before[index] ?? null;
    const a = after[index] ?? null;
    if (b && !a) {
      out.push({ kind: "removed", index, before: b, after: null, changedFields: [] });
      continue;
    }
    if (!b && a) {
      out.push({ kind: "added", index, before: null, after: a, changedFields: [] });
      continue;
    }
    if (b && a) {
      const fields: StepChangedField[] = [];
      if (textOf(b.title) !== textOf(a.title)) fields.push("title");
      if (textOf(b.instruction) !== textOf(a.instruction)) fields.push("instruction");
      if (textOf(b.acceptance) !== textOf(a.acceptance)) fields.push("acceptance");
      if ((b.evidenceRequired !== false) !== (a.evidenceRequired !== false)) fields.push("evidenceRequired");
      out.push({
        kind: fields.length > 0 ? "changed" : "unchanged",
        index,
        before: b,
        after: a,
        changedFields: fields,
      });
    }
  }
  return out;
}

/** 把步骤差异化成右栏「这次改了哪几步」的人话条目（只列真实发生的增删改）。 */
export function summarizeStepDiff(diff: readonly StepDiffEntry[]): readonly string[] {
  const lines: string[] = [];
  for (const entry of diff) {
    const position = entry.index + 1;
    if (entry.kind === "added") {
      lines.push(`新增第 ${position} 步：${stepLabel(entry.after)}`);
    } else if (entry.kind === "removed") {
      lines.push(`删去第 ${position} 步：${stepLabel(entry.before)}`);
    } else if (entry.kind === "changed") {
      const fieldText = entry.changedFields.map((field) => STEP_FIELD_LABELS[field]).join("、");
      const oldTitle = stepLabel(entry.before);
      const newTitle = stepLabel(entry.after);
      if (oldTitle !== newTitle) {
        lines.push(`第 ${position} 步改题为「${newTitle}」（原为：${oldTitle}），调整了${fieldText}`);
      } else {
        lines.push(`第 ${position} 步「${newTitle}」调整了${fieldText}`);
      }
    }
  }
  return lines;
}

/** 线上正在用的修订：优先 `currentRevisionId` 指向的那条，其次最新已发布版本。 */
export function pickLiveRevision<T extends GrowthRevisionLike>(
  revisions: readonly T[] | null | undefined,
  currentRevisionId?: string | null,
): T | null {
  const list = revisions ?? [];
  if (currentRevisionId) {
    const hit = list.find((revision) => revision.revisionId === currentRevisionId);
    if (hit) return hit;
  }
  const published = list.filter((revision) => revision.status === "published");
  if (published.length > 0) {
    return published.reduce((best, item) => ((item.revision ?? 0) > (best.revision ?? 0) ? item : best));
  }
  return null;
}

/**
 * 提案对应的候选修订：最新的 draft / proposed / admitted 修订。
 * 不把线上版本当候选（`liveId` 明确排除）。
 */
export function pickCandidateRevision<T extends GrowthRevisionLike>(
  revisions: readonly T[] | null | undefined,
  liveId?: string | null,
): T | null {
  const list = (revisions ?? []).filter(
    (revision) =>
      typeof revision.revisionId === "string"
      && revision.revisionId !== liveId
      && (revision.status === "draft" || revision.status === "proposed" || revision.status === "admitted"),
  );
  if (list.length === 0) return null;
  return list.reduce((best, item) => ((item.revision ?? 0) > (best.revision ?? 0) ? item : best));
}

/**
 * The function id linked to a memory-admission proposal's scope.
 *
 * 后端真实字段（`m4-decision-evolution-store.ts:384-461`、`decision-evolution.ts:541-553`）：
 * `storyCard.provenanceKind === "function"` 且 `storyCard.provenanceId` 就是
 * `findLinkedFunction(scopeId)` 命中的 `functionId`（`buildHumanStoryCard` L551-552）。
 * DecisionProposalView 没有任何候选/目标修订 id 字段（无 functionId / revisionId）。
 */
export function proposalLinkedFunctionId(proposal: unknown): string {
  if (!proposal || typeof proposal !== "object") return "";
  const record = proposal as Record<string, unknown>;
  const story = record.storyCard && typeof record.storyCard === "object"
    ? (record.storyCard as Record<string, unknown>)
    : null;
  if (story && story.provenanceKind === "function" && typeof story.provenanceId === "string") {
    return story.provenanceId.trim();
  }
  return "";
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

export interface ObservedOutcome {
  readonly at: string;
  readonly success: boolean;
  readonly note: string;
}

export interface ObservedSummary {
  /** 已登记的成功 + 失败次数（真实 samples；为 0 表示没有任何登记记录）。 */
  readonly samples: number;
  readonly successCount: number;
  readonly failureCount: number;
  readonly lastObservedAt: string | null;
  readonly lastOutcomes: readonly ObservedOutcome[];
}

/** 读取真实修订的 `observedJson`（登记过的试用结果汇总）；没有任何登记时返回 null。 */
export function readObserved(revision: GrowthRevisionLike | null | undefined): ObservedSummary | null {
  const raw = revision?.observedJson;
  if (!raw || typeof raw !== "object") return null;
  const samples = finiteNumber(raw.samples) ?? 0;
  const successCount = finiteNumber(raw.successCount) ?? 0;
  const failureCount = finiteNumber(raw.failureCount) ?? Math.max(0, samples - successCount);
  if (samples <= 0 && successCount <= 0 && failureCount <= 0) return null;
  const outcomesRaw = Array.isArray(raw.lastOutcomes) ? raw.lastOutcomes : [];
  const lastOutcomes: ObservedOutcome[] = [];
  for (const item of outcomesRaw) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    lastOutcomes.push({
      at: nonEmptyString(record.at) ?? "",
      success: record.success === true,
      note: typeof record.note === "string" ? record.note : "",
    });
  }
  return {
    samples: Math.max(0, samples),
    successCount: Math.max(0, successCount),
    failureCount: Math.max(0, failureCount),
    lastObservedAt: nonEmptyString(raw.lastObservedAt),
    lastOutcomes,
  };
}

export interface UtilitySummary {
  readonly score: number | null;
  readonly successRate: number | null;
  readonly samples: number | null;
}

/** 读取真实修订的 `utilityJson`（score 在样本不足时为 null，不得当成 0）。 */
export function readUtility(revision: GrowthRevisionLike | null | undefined): UtilitySummary | null {
  const raw = revision?.utilityJson;
  if (!raw || typeof raw !== "object") return null;
  const score = finiteNumber(raw.score);
  const successRate = finiteNumber(raw.successRate);
  const samples = finiteNumber(raw.samples);
  if (score === null && successRate === null && samples === null) return null;
  return { score, successRate, samples };
}

/** 一次通过率（0–100，保留 1 位小数）：优先 observed 的成功/样本，其次 utility.successRate（0–1）。 */
export function readSuccessRatePercent(revision: GrowthRevisionLike | null | undefined): number | null {
  const observed = readObserved(revision);
  if (observed && observed.samples > 0) {
    return Math.round((observed.successCount / observed.samples) * 1000) / 10;
  }
  const utility = readUtility(revision);
  if (utility && utility.successRate !== null) {
    const rate = utility.successRate > 1 ? utility.successRate / 100 : utility.successRate;
    const clamped = Math.max(0, Math.min(1, rate));
    return Math.round(clamped * 1000) / 10;
  }
  return null;
}

export interface ScorecardRow {
  readonly key: string;
  readonly label: string;
  readonly before: number;
  readonly after: number;
  readonly unit: "percent" | "score";
  readonly direction: "better" | "worse" | "same";
}

export interface ScorecardResult {
  readonly rows: readonly ScorecardRow[];
  /** 真实退化项（候选新值 < 旧值）。 */
  readonly degraded: readonly ScorecardRow[];
  /** 真实变好项。 */
  readonly improved: readonly ScorecardRow[];
  readonly notes: readonly string[];
  readonly hasData: boolean;
}

/**
 * 记分卡对账（只读真实数据）：
 * - 一次通过率：新旧都有数据才产出对照行；任一侧缺数据写入 notes 如实说明；
 * - 综合得分：`utilityJson.score` 非 null 才对照（样本不足为 null 时写入 notes）；
 * - 退化判定按后端规则：候选成功率 < 线上成功率 即退化。
 */
export function buildScorecard(
  live: GrowthRevisionLike | null | undefined,
  candidate: GrowthRevisionLike | null | undefined,
): ScorecardResult {
  const rows: ScorecardRow[] = [];
  const notes: string[] = [];
  const liveRate = readSuccessRatePercent(live);
  const candidateRate = readSuccessRatePercent(candidate);
  if (liveRate !== null && candidateRate !== null) {
    rows.push({
      key: "successRate",
      label: "一次通过率",
      before: liveRate,
      after: candidateRate,
      unit: "percent",
      direction: candidateRate > liveRate ? "better" : candidateRate < liveRate ? "worse" : "same",
    });
  } else if (liveRate === null && candidateRate === null) {
    notes.push("一次通过率：暂无该项数据");
  } else if (liveRate === null) {
    notes.push("一次通过率：旧版暂无该项数据");
  } else {
    notes.push("一次通过率：候选版暂无该项数据");
  }

  const liveUtility = readUtility(live);
  const candidateUtility = readUtility(candidate);
  const liveScore = liveUtility?.score ?? null;
  const candidateScore = candidateUtility?.score ?? null;
  if (liveScore !== null && candidateScore !== null) {
    rows.push({
      key: "utilityScore",
      label: "综合得分",
      before: liveScore,
      after: candidateScore,
      unit: "score",
      direction: candidateScore > liveScore ? "better" : candidateScore < liveScore ? "worse" : "same",
    });
  } else if ((liveUtility || candidateUtility) && (liveScore === null || candidateScore === null)) {
    const lowSample =
      (liveUtility?.samples !== null && liveUtility?.samples !== undefined && liveUtility.samples > 0 && liveUtility.samples < 3)
      || (candidateUtility?.samples !== null && candidateUtility?.samples !== undefined && candidateUtility.samples > 0 && candidateUtility.samples < 3);
    notes.push(lowSample ? "综合得分：样本不足 3 次，暂不计分" : "综合得分：暂无该项数据");
  }

  if (rows.length === 0 && notes.length === 0) notes.push("暂无记分卡指标数据");

  return {
    rows,
    degraded: rows.filter((row) => row.direction === "worse"),
    improved: rows.filter((row) => row.direction === "better"),
    notes,
    hasData: rows.length > 0,
  };
}

/** 百分比/得分的人话格式。 */
export function formatMetricValue(value: number, unit: "percent" | "score"): string {
  if (unit === "percent") {
    return `${Number.isInteger(value) ? value : value.toFixed(1)}%`;
  }
  // 后端 `UtilityScore.score = successRate × confidence`（0–1 小数，见 function-scorecard.ts:126-143）。
  // 保留两位小数，0.72 与 0.69 不会被抹成同一个显示值。
  return value.toFixed(2);
}

export type GrowthBucket = "ready" | "brewing" | "approvals";

export interface GrowthQueueRow {
  readonly key: string;
  readonly bucket: "ready" | "brewing";
}

export interface GrowthApprovalRow {
  readonly key: string;
  readonly approvalId: string;
}

/** 已处理条目的本地结果状态（留在原处展示，避免刷新后从待拍板队列被自动顶掉）。 */
export type HandledResult = "adopted" | "snoozed" | "rejected" | "approved" | "approval-rejected";

/** 把任意输入（测试用例 input 对象）排版成可读文本；空对象返回空串。 */
export function formatCaseInput(input: unknown): string {
  if (input === null || input === undefined) return "";
  if (typeof input === "string") return input.trim();
  if (typeof input === "number" || typeof input === "boolean") return String(input);
  if (Array.isArray(input)) return input.map((item) => formatCaseInput(item)).filter(Boolean).join("\n");
  if (typeof input === "object") {
    const record = input as Record<string, unknown>;
    const keys = Object.keys(record);
    if (keys.length === 0) return "";
    if (keys.length === 1 && typeof record[keys[0]!] === "string") return String(record[keys[0]!]).trim();
    const lines: string[] = [];
    for (const key of keys) {
      const value = record[key];
      const rendered = typeof value === "string" ? value.trim() : formatCaseInput(value);
      if (rendered) lines.push(`${key}：${rendered}`);
    }
    return lines.join("\n");
  }
  return "";
}

export const PROPOSAL_KIND_LABELS: Readonly<Record<string, string>> = {
  rule: "经验规则",
  lesson: "工作经验",
  procedure: "工作流程",
  preference: "偏好习惯",
};

export const CASE_KIND_LABELS: Readonly<Record<string, string>> = {
  golden: "正例",
  negative: "反例",
  calibration: "校准",
  regression: "回归",
};

export const REVISION_STATUS_LABELS: Readonly<Record<string, string>> = {
  draft: "草稿",
  proposed: "待审",
  admitted: "已准入",
  published: "已发布",
  superseded: "已被替代",
  rolled_back: "已回滚",
  rejected: "已拒绝",
  withdrawn: "已撤回",
};
