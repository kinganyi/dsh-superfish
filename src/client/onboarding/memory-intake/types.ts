/**
 * Client-side DTOs for the onboarding "memory intake" dialog.
 * Kept local to the client so the browser bundle never imports app/host modules.
 */

export interface MiItem {
  readonly id: string;
  readonly relPath: string;
  readonly title: string;
  readonly kind: string;
  readonly contentSha256: string;
  readonly sizeBytes: number;
  readonly state: string;
  readonly processed: boolean;
  readonly outcome: string;
  readonly updated: boolean;
  readonly needsUpdate: boolean;
  readonly aiVisible: boolean;
  readonly summary: string;
  readonly summaryStatus: string;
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
}

export interface MiSkipped {
  readonly relPath: string;
  readonly category: string;
  readonly reason: string;
  readonly duplicateOf?: string;
}

export interface MiSkipSummary {
  readonly category: string;
  readonly count: number;
  readonly label: string;
}

export interface MiCounts {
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

export interface MiGraph {
  readonly tagCount: number;
  readonly tags: readonly string[];
  readonly docLinkCount: number;
  readonly docLinks: ReadonlyArray<{ readonly fromDocId: string; readonly fromTitle: string; readonly toDocId: string; readonly toTitle: string }>;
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

export interface MiRunStatus {
  readonly runId: string;
  readonly status: string;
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
  readonly counts: MiCounts;
  readonly items: readonly MiItem[];
  readonly skipped: readonly MiSkipped[];
  readonly skipSummary: readonly MiSkipSummary[];
  readonly graph: MiGraph;
  readonly analysis: { readonly batchId: string | null; readonly status: string | null; readonly processedCount: number | null; readonly note: string | null };
  readonly rollback: {
    readonly available: boolean;
    readonly rolledBackDocs: number;
    readonly skippedDocs: number;
    readonly retainedMemoryEntryIds: readonly string[];
    readonly message: string | null;
  };
  readonly resultOk: boolean;
  readonly errors: ReadonlyArray<{ readonly relPath?: string; readonly message: string }>;
}

export interface MiPreview {
  readonly folderLabel: string;
  readonly totalFiles: number;
  readonly candidates: number;
  readonly skipped: number;
  readonly duplicate: number;
  readonly skipSummary: readonly MiSkipSummary[];
  readonly duplicates: ReadonlyArray<{ readonly relPath: string; readonly duplicateOf: string }>;
}

export interface MiPickResponse {
  readonly handle?: string;
  readonly name?: string;
  readonly cancelled?: boolean;
}
