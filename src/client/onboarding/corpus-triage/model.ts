/**
 * Pure view model for `<CorpusTriageDialog>`.
 *
 * The real `AnalysisAutoRunner` stays the single source of truth. This module only merges the
 * three read endpoints into honest labels/counts: no fake percentages, no optimistic "done".
 */
import type {
  AnalysisAutoRunStateDto,
  AnalysisBatchDto,
  AnalysisOverviewDto,
  CorpusStorageOverviewDto,
} from "../../api.ts";

export interface CorpusTriageSnapshot {
  readonly corpus: CorpusStorageOverviewDto | null;
  readonly runs: readonly AnalysisAutoRunStateDto[] | null;
  readonly analysis: AnalysisOverviewDto | null;
}

export const EMPTY_CORPUS_TRIAGE_SNAPSHOT: CorpusTriageSnapshot = {
  corpus: null,
  runs: null,
  analysis: null,
};

export type CorpusTriageStatusKey =
  | "idle"
  | "running"
  | "stopping"
  | "stopped"
  | "done"
  | "failed"
  | "unknown";

export type CorpusTriageTone = "neutral" | "accent" | "ok" | "warn" | "danger";

export interface CorpusTriageMetrics {
  readonly triaged: number;
  readonly highValue: number;
  readonly junk: number;
  readonly skip: number;
  readonly failed: number;
}

export interface CorpusTriageView {
  readonly statusKey: CorpusTriageStatusKey;
  readonly statusLabel: string;
  readonly tone: CorpusTriageTone;
  readonly stageLabel: string;
  readonly currentLabel: string | null;
  readonly batchLabel: string;
  readonly processedCount: number | null;
  readonly metrics: CorpusTriageMetrics | null;
  readonly backfillLabel: string;
  readonly errors: readonly string[];
  readonly isActive: boolean;
  readonly isRunning: boolean;
  readonly isStopping: boolean;
  readonly otherActiveLabel: string | null;
  readonly hasHighValueHint: boolean;
  readonly showResultButton: boolean;
  readonly isEmpty: boolean;
  readonly hasRunHistory: boolean;
  readonly hint: string;
}

const GROUP_KIND_LABELS: Readonly<Record<string, string>> = {
  vault_analysis: "知识库分析",
  corpus_triage: "语料粗筛",
  memory_consolidate: "记忆整理与职能打磨",
};

export function corpusTriageGroupKindLabel(kind: string): string {
  return GROUP_KIND_LABELS[kind] ?? "其它分析";
}

export function isAutoRunLive(run: AnalysisAutoRunStateDto | null | undefined): boolean {
  return run?.status === "running" || run?.status === "stopping";
}

function safeCount(value: unknown): number {
  const n = typeof value === "number" && Number.isFinite(value) ? value : 0;
  return Math.max(0, Math.floor(n));
}

function safeText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function selectCorpusTriageRun(
  runs: readonly AnalysisAutoRunStateDto[] | null | undefined,
): {
  readonly corpusTriage: AnalysisAutoRunStateDto | null;
  readonly otherActive: readonly AnalysisAutoRunStateDto[];
} {
  const list = runs ?? [];
  return {
    corpusTriage: list.find((run) => run.groupKind === "corpus_triage") ?? null,
    otherActive: list.filter(
      (run) => run.groupKind !== "corpus_triage" && isAutoRunLive(run),
    ),
  };
}

export function deriveCorpusTriageView(snapshot: CorpusTriageSnapshot): CorpusTriageView {
  const { corpus, runs, analysis } = snapshot;
  const { corpusTriage, otherActive } = selectCorpusTriageRun(runs);

  const rawStatus = corpusTriage?.status;
  const statusKey: CorpusTriageStatusKey =
    rawStatus === "idle"
    || rawStatus === "running"
    || rawStatus === "stopping"
    || rawStatus === "stopped"
    || rawStatus === "done"
    || rawStatus === "failed"
      ? rawStatus
      : "unknown";

  const statusLabel =
    statusKey === "idle"
      ? "未在运行"
      : statusKey === "running"
        ? "正在粗筛"
        : statusKey === "stopping"
          ? "正在停止"
          : statusKey === "stopped"
            ? "已停止"
            : statusKey === "done"
              ? "本轮已完成"
              : statusKey === "failed"
                ? "粗筛失败"
                : "状态暂不可用";

  const tone: CorpusTriageTone =
    statusKey === "running"
      ? "accent"
      : statusKey === "done"
        ? "ok"
        : statusKey === "failed"
          ? "danger"
          : statusKey === "stopping" || statusKey === "stopped"
            ? "warn"
            : "neutral";

  const recentBatches = analysis?.recentBatches ?? [];
  const corpusBatches: readonly AnalysisBatchDto[] = recentBatches.filter(
    (batch) => batch.groupKind === "corpus_triage",
  );
  const latestBatch = corpusBatches[0] ?? null;
  const liveBatch =
    corpusTriage?.currentBatchId
      ? recentBatches.find((batch) => batch.batchId === corpusTriage.currentBatchId) ?? null
      : null;
  const liveBatchLive =
    liveBatch !== null && (liveBatch.status === "running" || liveBatch.status === "queued");
  const liveBatchFailed = liveBatch?.phase === "failed";

  const batchesStarted = safeCount(corpusTriage?.batchesStarted);

  let stageLabel: string;
  if (!corpusTriage) {
    stageLabel = "未获取到自动运行状态";
  } else if (statusKey === "running") {
    if (liveBatch) {
      switch (liveBatch.phase) {
        case "queued":
          stageLabel = "当前批次排队中";
          break;
        case "running_llm":
          stageLabel = "模型粗筛中";
          break;
        case "reporting":
          stageLabel = "正在汇总批次结果";
          break;
        case "done":
          stageLabel = "批次刚完成，准备下一批";
          break;
        case "failed":
          stageLabel = "批次处理失败";
          break;
        case "aborted":
          stageLabel = "批次已中止";
          break;
        default:
          stageLabel = "正在处理当前批次";
      }
    } else {
      stageLabel = "正在准备下一批";
    }
  } else if (statusKey === "stopping") {
    stageLabel = "正在停止后续批次";
  } else if (statusKey === "stopped") {
    stageLabel = "已停止后续批次";
  } else if (statusKey === "done") {
    stageLabel = "本轮已完成";
  } else if (statusKey === "failed") {
    stageLabel = liveBatchFailed ? "批次处理失败" : "粗筛失败";
  } else if (statusKey === "idle") {
    stageLabel = liveBatchLive ? "有粗筛批次正在处理" : "尚未开始";
  } else {
    stageLabel = "未获取到自动运行状态";
  }

  const currentLabel =
    (statusKey === "running" || liveBatchLive) && safeText(liveBatch?.currentLabel)
      ? safeText(liveBatch?.currentLabel)
      : null;

  let batchLabel: string;
  if (!corpusTriage) {
    batchLabel = "—";
  } else if (liveBatch && corpusTriage.currentBatchId) {
    const shownBatches = Math.max(1, batchesStarted);
    batchLabel =
      `已开始 ${shownBatches} 批 · 当前批次 ` +
      `${safeCount(liveBatch.processedCount)}/${safeCount(liveBatch.itemCount)} 条`;
  } else if (batchesStarted > 0) {
    batchLabel = `已开始 ${batchesStarted} 批`;
  } else {
    batchLabel = statusKey === "done" ? "0 批（没有待处理的新内容）" : "尚未开始";
  }

  const liveProcessed =
    (statusKey === "running" || statusKey === "stopping") && liveBatch
      ? safeCount(liveBatch?.processedCount)
      : 0;
  const processedCount = corpusTriage
    ? safeCount(corpusTriage.itemsProcessed) + liveProcessed
    : null;

  let metrics: CorpusTriageMetrics | null = null;
  if (analysis) {
    const triaged = safeCount(analysis.corpusTriagedSegments);
    const highValue = safeCount(analysis.corpusHighValueSegments);
    const junk = safeCount(analysis.corpusJunkSegments);
    const skip = Math.max(0, triaged - highValue - junk);
    const latestFailed = latestBatch?.phase === "failed" ? latestBatch : null;
    const failed = latestFailed
      ? Math.max(0, safeCount(latestFailed.itemCount) - safeCount(latestFailed.processedCount))
      : 0;
    metrics = { triaged, highValue, junk, skip, failed };
  }

  const backfill = corpus?.backfill ?? null;
  const backfillRunning = backfill?.running === true;
  let backfillLabel = "—";
  if (backfill) {
    if (backfillRunning) {
      const total = safeCount(backfill.totalFiles);
      const processed = safeCount(backfill.processedFiles);
      const added = safeCount(backfill.totalSegmentsAdded);
      backfillLabel = total > 0
        ? `正在补采 ${processed}/${total} 个文件 · 新增 ${added} 段`
        : "正在检查允许来源…";
    } else if (safeText(backfill.lastError)) {
      backfillLabel = "上次补采有异常";
    } else if (safeText(backfill.lastCompletedAt)) {
      backfillLabel = `当前未在补采 · 最近新增 ${safeCount(backfill.totalSegmentsAdded)} 段`;
    } else {
      backfillLabel = "当前未在补采";
    }
  }

  const errors: string[] = [];
  const pushError = (value: string): void => {
    const text = value.trim();
    if (text && !errors.includes(text)) errors.push(text);
  };
  pushError(safeText(corpusTriage?.lastError));
  const latestFailedForError =
    latestBatch && latestBatch.phase === "failed" && statusKey !== "running" && statusKey !== "stopping"
      ? latestBatch
      : null;
  pushError(safeText(latestFailedForError?.errorMessage));
  if (backfill && !backfillRunning) {
    const backfillError = safeText(backfill.lastError);
    if (backfillError) pushError(`历史来源补采未完成：${backfillError}`);
  }

  const otherActiveLabel = otherActive.length > 0
    ? otherActive.map((run) => corpusTriageGroupKindLabel(run.groupKind)).join("、")
    : null;

  const hasRunHistory =
    (metrics?.triaged ?? 0) > 0
    || latestBatch !== null
    || (statusKey !== "idle" && statusKey !== "unknown");

  const isEmpty =
    corpus !== null
    && runs !== null
    && analysis !== null
    && statusKey === "idle"
    && (metrics?.triaged ?? 0) === 0
    && latestBatch === null
    && !backfillRunning;

  const isActive =
    statusKey === "running"
    || statusKey === "stopping"
    || backfillRunning
    || liveBatchLive
    || otherActive.length > 0;

  const hasResults =
    (metrics?.triaged ?? 0) > 0
    || (statusKey !== "idle" && statusKey !== "unknown")
    || latestBatch !== null;

  let hint: string;
  if (statusKey === "running") {
    hint = "粗筛按批处理，整轮总量未知，所以不显示百分比；当前批次进度见上方。";
  } else if (statusKey === "stopping") {
    hint = "正在停止后续批次，已完成结果保留。";
  } else if (statusKey === "stopped") {
    hint = "已停止后续批次，已完成结果保留。重新开始会发起新一轮，不删除项目、记忆或结果。";
  } else if (statusKey === "failed") {
    hint = "本轮未完成，原因见上方。处理后重新点击开启即可；已完成的结果会保留。";
  } else if (statusKey === "done") {
    hint = (processedCount ?? 0) > 0
      ? "本轮已完成；已完成结果保留。需要处理新对话时可再开启一轮。"
      : "本轮没有需要处理的新内容。可以先到「记忆」录入资料，或等有新对话后再开启一轮。";
  } else if (statusKey === "unknown") {
    hint = "自动运行状态暂不可用；仍可点击「开启一轮语料粗筛」，由服务端校验当前占用。";
  } else if (otherActive.length > 0) {
    hint = `其它分析任务「${otherActiveLabel}」正在运行。等它结束或先在分析页停止它，再开启本轮粗筛。`;
  } else if (liveBatchLive) {
    hint = "有粗筛批次正在处理。等它结束或先到分析页停止当前批次，再开启新一轮。";
  } else if (hasRunHistory) {
    hint = "宿主重启后自动运行状态会重置为未运行；已完成结果保留，可重新开启一轮。";
  } else {
    hint = "还没有粗筛记录。点击下方「开启一轮语料粗筛」时才会同步允许来源并调用模型。";
  }

  return {
    statusKey,
    statusLabel,
    tone,
    stageLabel,
    currentLabel,
    batchLabel,
    processedCount,
    metrics,
    backfillLabel,
    errors,
    isActive,
    isRunning: statusKey === "running",
    isStopping: statusKey === "stopping",
    otherActiveLabel,
    hasHighValueHint: (metrics?.highValue ?? 0) > 0,
    showResultButton: hasResults,
    isEmpty,
    hasRunHistory,
    hint,
  };
}
