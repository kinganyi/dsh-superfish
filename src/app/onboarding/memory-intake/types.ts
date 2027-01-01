/**
 * Shared DTOs for the onboarding "memory intake" flow (`memory-intake/**`).
 *
 * The flow is: native folder pick -> opaque directory grant -> local inventory
 * (reusing `analyzeIngestDirectory`) -> per-file AI classification/summary ->
 * explicit confirm -> formal Vault ingest + memory entries + graph edges.
 */

export type MemoryIntakeKind = "article" | "messy" | "structured";

export type MemoryIntakeSummaryStatus = "ai" | "failed" | "local-empty";

export type MemoryIntakeOutcome = "pending" | "ready" | "committed" | "updated" | "duplicate" | "skipped" | "failed";

export type MemoryIntakeSkipCategory =
  | "blacklist"
  | "large"
  | "unsupported"
  | "unreadable"
  | "sensitive"
  | "unparseable"
  | "duplicate"
  | "other";

export interface MemoryIntakeSkippedFile {
  readonly relPath: string;
  readonly category: MemoryIntakeSkipCategory;
  readonly reason: string;
  readonly sizeBytes?: number;
  readonly contentSha256?: string;
  readonly duplicateOf?: string;
}

export interface MemoryIntakeItem {
  readonly id: string;
  readonly relPath: string;
  readonly title: string;
  readonly kind: MemoryIntakeKind;
  readonly contentSha256: string;
  readonly sizeBytes: number;
  readonly state: "pending" | "done";
  readonly processed: boolean;
  readonly outcome: MemoryIntakeOutcome;
  readonly updated: boolean;
  readonly needsUpdate: boolean;
  readonly aiVisible: boolean;
  readonly summary: string;
  readonly summaryStatus: MemoryIntakeSummaryStatus;
  readonly summaryModel?: string;
  readonly summaryError?: string;
  readonly tags: readonly string[];
  readonly evidenceLinks: readonly string[];
  readonly uncertainRelations: readonly string[];
  readonly docId?: string;
  readonly docVersion?: number;
  readonly memoryEntryId?: string;
  readonly memoryError?: string;
  readonly error?: string;
  readonly commitError?: string;
  readonly duplicateOf?: string;
}

export interface MemoryIntakeCounts {
  readonly totalFiles: number;
  readonly candidates: number;
  readonly ready: number;
  readonly added: number;
  readonly updated: number;
  readonly duplicate: number;
  readonly skipped: number;
  readonly failed: number;
  readonly summaryFailed: number;
  readonly memoriesCreated: number;
}

export interface MemoryIntakeSkipSummary {
  readonly category: MemoryIntakeSkipCategory;
  readonly count: number;
  readonly label: string;
}

export interface MemoryIntakeGraphView {
  readonly tagCount: number;
  readonly tags: readonly string[];
  readonly docLinkCount: number;
  readonly docLinks: ReadonlyArray<{
    readonly fromDocId: string;
    readonly fromTitle: string;
    readonly toDocId: string;
    readonly toTitle: string;
  }>;
  readonly memoryLinkCount: number;
  readonly provenance: ReadonlyArray<{
    readonly relPath: string;
    readonly title: string;
    readonly docId: string;
    readonly contentSha256: string;
    readonly aiVisible: boolean;
    readonly tags: readonly string[];
    readonly linkedTitles: readonly string[];
  }>;
  readonly uncertainRelations: ReadonlyArray<{ readonly relPath: string; readonly target: string }>;
  readonly analyzedDocCount: number;
}

export interface MemoryIntakeAnalysisView {
  readonly batchId: string | null;
  readonly status: string | null;
  readonly processedCount: number | null;
  readonly note: string | null;
}

export interface MemoryIntakeRollbackSkippedDetail {
  readonly relPath: string;
  readonly category: "changed" | "trash_failed";
  readonly code?: string;
  readonly reason: string;
}

export interface MemoryIntakeRollbackView {
  readonly available: boolean;
  readonly rolledBackDocs: number;
  readonly skippedDocs: number;
  readonly retainedMemoryEntryIds: readonly string[];
  readonly message: string | null;
  readonly skipped?: readonly MemoryIntakeRollbackSkippedDetail[];
}

export interface MemoryIntakeRunStatus {
  readonly runId: string;
  readonly status: "running" | "paused" | "ready_for_confirm" | "completed" | "rolled_back" | "failed" | "budget_stopped";
  readonly directoryName: string;
  readonly folderLabel: string;
  readonly allowAiAnalysis: boolean;
  readonly modelLabel: string | null;
  readonly modelAvailable: boolean;
  readonly directoryValid: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly stageLabel: string;
  readonly progress: { readonly total: number; readonly processed: number; readonly percent: number };
  readonly counts: MemoryIntakeCounts;
  readonly items: readonly MemoryIntakeItem[];
  readonly skipped: readonly MemoryIntakeSkippedFile[];
  readonly skipSummary: readonly MemoryIntakeSkipSummary[];
  readonly graph: MemoryIntakeGraphView;
  readonly analysis: MemoryIntakeAnalysisView;
  readonly rollback: MemoryIntakeRollbackView;
  readonly resultOk: boolean;
  readonly errors: ReadonlyArray<{ readonly relPath?: string; readonly message: string }>;
}

export interface MemoryIntakePreview {
  readonly folderLabel: string;
  readonly totalFiles: number;
  readonly candidates: number;
  readonly skipped: number;
  readonly duplicate: number;
  readonly skipSummary: readonly MemoryIntakeSkipSummary[];
  readonly duplicates: ReadonlyArray<{ readonly relPath: string; readonly duplicateOf: string }>;
}

export interface MemoryIntakePickResult {
  readonly handle: string;
  readonly name: string;
}

export interface MemoryIntakeModelRequest {
  readonly fileName: string;
  readonly content: string;
  readonly signal: AbortSignal;
}

export interface MemoryIntakeModelResult {
  readonly ok: boolean;
  readonly title?: string;
  readonly kind?: "article" | "messy";
  readonly summary?: string;
  readonly tags?: readonly string[];
  readonly relations?: readonly string[];
  readonly error?: string;
  readonly usageTokens?: number;
  readonly modelLabel?: string;
}

export interface MemoryIntakeModelPort {
  readonly label: string;
  classify(request: MemoryIntakeModelRequest): Promise<MemoryIntakeModelResult>;
  /**
   * Optional real availability probe (default selection present + host stream ready +
   * catalog check). Omitted on custom/test ports: a non-null port without the probe is
   * assumed usable, matching historical behavior.
   */
  isAvailable?(): Promise<boolean>;
}
