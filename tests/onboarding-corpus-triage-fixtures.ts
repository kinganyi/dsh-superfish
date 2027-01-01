/**
 * Shared plain-object fixtures for onboarding corpus-triage tests.
 * These mirror the real DTO shapes returned by the existing SuperFish routes.
 */
import type {
  AnalysisAutoRunStateDto,
  AnalysisBatchDto,
  AnalysisOverviewDto,
  CorpusStorageOverviewDto,
} from "../src/client/api.ts";

export type BackfillDto = CorpusStorageOverviewDto["backfill"];

export function makeBackfill(overrides: Partial<BackfillDto> = {}): BackfillDto {
  return {
    running: false,
    totalFiles: 0,
    processedFiles: 0,
    totalSegmentsAdded: 0,
    currentAdapter: null,
    currentFile: null,
    startedAt: null,
    updatedAt: null,
    lastCompletedAt: null,
    lastError: null,
    ...overrides,
  };
}

export function makeCorpusOverview(
  overrides: Partial<CorpusStorageOverviewDto> = {},
): CorpusStorageOverviewDto {
  return {
    corpusRoot: "C:/corpus",
    hotDbPath: "C:/corpus/hot.sqlite",
    hotDbBytes: 0,
    hotMaxBytes: 1_610_612_736,
    hotUsageRatio: 0,
    dialogueSegments: 100,
    toolSummarySegments: 0,
    totalSessions: 10,
    coldVolumes: [],
    missingVolumesCount: 0,
    degradedCount: 0,
    tombstonesCount: 0,
    tieringConfig: {
      hotRetentionDays: 180,
      hotMaxBytes: 1_610_612_736,
      toolSummaryRetentionDays: 90,
      includeReasoning: false,
    },
    adapters: [],
    backfill: makeBackfill(),
    ...overrides,
  };
}

export function makeAutoRunState(
  overrides: Partial<AnalysisAutoRunStateDto> = {},
): AnalysisAutoRunStateDto {
  return {
    groupKind: "corpus_triage",
    status: "idle",
    currentBatchId: null,
    batchesStarted: 0,
    itemsProcessed: 0,
    lastError: null,
    startedAt: null,
    updatedAt: "2026-12-30T17:00:00.000Z",
    endedAt: null,
    order: "newest",
    includeSubagents: false,
    stopReason: null,
    ...overrides,
  };
}

export function makeBatch(overrides: Partial<AnalysisBatchDto> = {}): AnalysisBatchDto {
  return {
    batchId: "batch-1",
    groupKind: "corpus_triage",
    stage: 1,
    cursorStart: 1,
    cursorEnd: 50,
    itemCount: 50,
    status: "running",
    keptCount: 0,
    junkCount: 0,
    proposalsCreated: 0,
    processedCount: 0,
    phase: "running_llm",
    currentLabel: "正在处理第一批",
    modelUsed: "default/default",
    errorMessage: null,
    startedAt: "2026-12-30T17:00:00.000Z",
    finishedAt: null,
    createdAt: "2026-12-30T17:00:00.000Z",
    updatedAt: "2026-12-30T17:00:00.000Z",
    ...overrides,
  };
}

export function makeAnalysisOverview(
  overrides: Partial<AnalysisOverviewDto> = {},
): AnalysisOverviewDto {
  return {
    vaultTotalDocs: 0,
    vaultAnalyzedDocs: 0,
    corpusTotalSegments: 100,
    corpusTriagedSegments: 0,
    corpusHighValueSegments: 0,
    corpusJunkSegments: 0,
    analystSessionsExcluded: 0,
    recentBatches: [],
    ...overrides,
  };
}
