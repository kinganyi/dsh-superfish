/**
 * Local DTO types for Sample 3 cold-start A (`OnboardingWizard`) and B (`IngestProgressCard`).
 * Aligned with `SAMPLE-3-API-CONTRACT.md` (`/superfish/api/v3`).
 */

export const ONBOARDING_DEFAULT_API_BASE = "/superfish/api/v3";

export type ScanMode = "synthetic" | "real_local_free";

export interface ScanStartResponse {
  readonly runId: string;
  readonly totalMainCandidates?: number;
  readonly skippedSubagentCount?: number;
  readonly skippedLoopCount?: number;
}

export interface ScanBubble {
  readonly clusterId: string;
  readonly label: string;
  readonly conversationCount: number;
  readonly folderCount: number;
  readonly sampleSessionTitles: readonly string[];
  readonly sampleSessionIds?: readonly string[];
}

export interface ModelBudgetInfo {
  readonly estimatedTokens: number;
  readonly maxCostYuan?: number;
  readonly modelLabel?: string;
}

export interface ScanProgressData {
  readonly runId: string;
  readonly state: "running" | "done" | "cancelled";
  readonly scannedMainCount: number;
  readonly totalMainCount: number;
  readonly skippedSubagentCount: number;
  readonly skippedLoopCount: number;
  readonly filteredPercentText: string;
  readonly bubbles: readonly ScanBubble[];
  readonly modelBudget?: ModelBudgetInfo;
  readonly skippedUnreadableCount?: number;
  readonly skippedTooLargeCount?: number;
  readonly failedDirectoryCount?: number;
  readonly truncatedFileCount?: number;
  readonly walkTruncated?: boolean;
  readonly invalidIdCount?: number;
  readonly partial?: boolean;
  readonly warning?: string;
  readonly completionNote?: string;
}

export interface DraftWorkline {
  readonly id: string;
  readonly name: string;
}

export interface DraftBot {
  readonly botId?: string;
  readonly name: string;
  readonly existing: boolean;
  readonly selected: boolean;
}

export interface DraftSession {
  readonly sessionId: string;
  readonly title: string;
  readonly selected: boolean;
}

export interface ProjectDraft {
  readonly draftId: string;
  readonly name: string;
  readonly goalText: string;
  readonly selected: boolean;
  readonly worklines: readonly DraftWorkline[];
  readonly recommendedBots: readonly DraftBot[];
  readonly sessions: readonly DraftSession[];
  readonly overlapHint?: string;
  readonly mergeIntoExisting?: boolean;
}

export interface CommitCreatedProject {
  readonly projectKey: string;
  readonly title: string;
  readonly streamCount?: number;
  readonly sessionCount?: number;
  readonly pendingActions?: readonly string[];
  readonly pendingFollowUps?: readonly OnboardingPendingFollowUp[];
}

export interface OnboardingPendingFollowUp {
  readonly field: string;
  readonly label: string;
  readonly reason: string;
  readonly status?: string;
}

export interface CommitResponseData {
  readonly batchId: string;
  readonly createdProjects: readonly CommitCreatedProject[];
  readonly message?: string;
  readonly skippedStaleIds?: readonly string[];
  readonly pendingFollowUps?: readonly OnboardingPendingFollowUp[];
}

export interface RollbackSkippedItem {
  readonly label: string;
  readonly reason?: string;
}

export interface RollbackResponseData {
  readonly rolledBack?: boolean;
  readonly removedCount?: number;
  readonly skippedEditedItems?: readonly RollbackSkippedItem[];
  readonly message?: string;
}

export type IngestRunStatusValue =
  | "running"
  | "paused"
  | "ready_for_confirm"
  | "completed"
  | "rolled_back"
  | "budget_stopped"
  | string;

export interface IngestFileDetail {
  readonly name: string;
  readonly sizeText?: string;
  readonly status?: string;
  readonly reason?: string;
  readonly skipReason?: string;
}

export interface IngestSkipReason {
  readonly reason: string;
  readonly count: number;
}

export interface IngestNotePreview {
  readonly id: string;
  readonly title: string;
  readonly sourceFile: string;
  readonly sourceExcerpt?: string;
  readonly tags?: readonly string[];
  readonly folder?: string;
  readonly selected?: boolean;
}

export interface IngestMemoryPreview {
  readonly id: string;
  readonly text: string;
  readonly scopeLabel: string;
  readonly selected?: boolean;
}

export interface IngestPrivacyReport {
  readonly redactedCount?: number;
  readonly secretFilesRedacted?: number;
  readonly filteredSubagentCount?: number;
  readonly injectionAttemptBlocked?: boolean;
  readonly blacklistSkippedCount?: number;
}

export interface IngestRunStatusData {
  readonly runId: string;
  readonly status: IngestRunStatusValue;
  readonly directoryName?: string;
  readonly totalFiles?: number;
  readonly skippedCount?: number;
  readonly pendingFiles?: number;
  readonly processedCount?: number;
  readonly stageLabel?: string;
  readonly progressPercent?: number;
  readonly usedTokens?: number;
  readonly maxTokens?: number;
  readonly notesPreview?: readonly IngestNotePreview[];
  readonly memoryPreview?: readonly IngestMemoryPreview[];
  readonly files?: readonly IngestFileDetail[];
  readonly fileDetails?: readonly IngestFileDetail[];
  readonly skipReasons?: readonly IngestSkipReason[];
  readonly privacyReport?: IngestPrivacyReport;
  readonly importBatchId?: string;
  readonly importedDocsCount?: number;
  readonly importedMemoryCount?: number;
  readonly libraryUrl?: string;
  readonly noticeText?: string;
  readonly injectionSampleText?: string;
  readonly summaryNote?: string;
}
