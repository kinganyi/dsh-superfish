/**
 * Onboarding phase 1 — project intake view contracts.
 * Pure types only so both the orchestration service and tests can share them.
 */
export type IntakeStageKey = "read" | "analyze" | "draft" | "commit" | "result";
export type IntakeStageState = "pending" | "running" | "done" | "failed" | "skipped";

export interface IntakeStageView {
  readonly key: IntakeStageKey;
  readonly label: string;
  readonly state: IntakeStageState;
  readonly detail?: string;
}

export interface GuideView {
  readonly workspaceId: string;
  readonly workspaceTitle: string;
  readonly workspacePath: string;
  readonly hostSessionId: string;
  readonly title: string;
  readonly reused: boolean;
}

export interface IntakeWorkspaceView {
  readonly id: string;
  readonly title: string;
  readonly path: string;
  readonly sessionIds: readonly string[];
  readonly isGuide: boolean;
}

export interface IntakeSessionView {
  readonly hostSessionId: string;
  readonly title: string;
  readonly cwd: string;
  readonly workspaceId: string | null;
  readonly updatedAt: string | null;
  readonly eventCount: number;
}

export interface IntakeMountedFunctionView {
  readonly functionId: string;
  readonly slug: string;
  readonly name: string;
  readonly status: string;
}

export interface IntakeBotView {
  readonly botId: string;
  readonly name: string;
  readonly isFlagship: boolean;
  readonly roleKey: string | null;
  readonly mountedFunctions: readonly IntakeMountedFunctionView[];
}

export interface IntakeEvidenceItem {
  readonly id: string;
  readonly title: string;
  readonly kind: string;
  readonly location?: string;
  readonly source: "library" | "outcome" | "snapshot";
}

export interface IntakeEvidence {
  readonly materials: readonly IntakeEvidenceItem[];
  readonly outcomes: readonly IntakeEvidenceItem[];
  readonly snapshots: readonly IntakeEvidenceItem[];
}

export interface IntakeDraftSession {
  readonly hostSessionId: string;
  readonly title: string;
  readonly cwd: string;
  readonly workspaceId: string | null;
  readonly botId: string;
  readonly botName: string;
  readonly selected: boolean;
  readonly reason: string;
}

export interface IntakeDraft {
  readonly name: string;
  readonly goalText: string;
  readonly sessions: readonly IntakeDraftSession[];
  readonly uncertainties: readonly string[];
  readonly pendingFollowUps: readonly string[];
  readonly evidence: IntakeEvidence;
  readonly selectedWorkspaceIds: readonly string[];
  readonly selectedSessionIds: readonly string[];
  /** Present when created from a single directory handle or a single existing workspace. */
  readonly sourceKind?: "directory" | "workspace";
  /** Safe display basename/title only — never an absolute path. */
  readonly sourceDirectoryName?: string;
}

export type IntakeProgressKind = "analyze" | "commit";
export type IntakeProgressStage = "guide" | "read" | "analyze" | "draft" | "commit" | "bind" | "result";

/** Structured progress persisted on the server; percent only advances on real milestones/counts. */
export interface IntakeProgressView {
  readonly kind: IntakeProgressKind;
  readonly stage: IntakeProgressStage;
  readonly label: string;
  readonly state: "running" | "done" | "failed";
  readonly completed: number;
  readonly total: number | null;
  readonly percent: number | null;
  readonly updatedAt: string;
}

export type IntakeLatestStatus = "analyzing" | "committing" | "draft" | "partial" | "completed";

export interface IntakeProgressResponse {
  readonly clientRequestId: string;
  readonly status: IntakeLatestStatus | null;
  readonly progress: IntakeProgressView | null;
  readonly analysisReady: boolean;
  readonly resultReady: boolean;
  readonly analysis: IntakeAnalysisResult | null;
  readonly result: IntakeCommitResult | null;
}

/** Read-only directory handle preview: titles/counts only, zero absolute paths. */
export interface IntakeDirectoryStatusView {
  readonly handle: string;
  readonly name: string;
  readonly registered: boolean;
  readonly workspaceId: string | null;
  readonly workspaceTitle: string | null;
  readonly sessionCount: number;
  readonly sessions: readonly { readonly hostSessionId: string; readonly title: string }[];
}

export interface IntakeModelRef {
  readonly provider: string;
  readonly model: string;
}

export interface IntakeAnalysisResult {
  readonly clientRequestId: string;
  readonly mode: "model" | "local_rules";
  readonly modelNote: string;
  readonly model: IntakeModelRef | null;
  readonly modelAttempted: boolean;
  readonly draft: IntakeDraft;
  readonly bots: readonly IntakeBotView[];
  readonly workspaces: readonly IntakeWorkspaceView[];
  readonly stages: readonly IntakeStageView[];
  readonly warnings: readonly string[];
  readonly guide: GuideView | null;
}

export interface IntakeSessionBinding {
  readonly hostSessionId: string;
  readonly title: string;
  readonly status: "bound" | "failed";
  readonly sessionUid?: string;
  readonly botId?: string;
  readonly botName?: string;
  readonly role?: string;
  readonly error?: { readonly code: string; readonly message: string };
}

export interface IntakeArtifactView {
  readonly deliveryId: string;
  readonly outcomeId: string;
  readonly outcomeName: string;
  readonly title: string;
  readonly kind: string;
  readonly hasSnapshot: boolean;
}

export interface IntakeCommitResult {
  readonly clientRequestId: string;
  readonly status: "completed" | "partial";
  readonly project: { readonly id: string; readonly key: string; readonly name: string };
  readonly sessions: readonly IntakeSessionBinding[];
  readonly sessionCount: number;
  readonly failedSessionCount: number;
  readonly materialsCount: number;
  readonly outcomesCount: number;
  readonly artifactCount: number;
  readonly snapshotsCount: number;
  readonly artifacts: readonly IntakeArtifactView[];
  readonly warnings: readonly string[];
  readonly pendingFollowUps: readonly string[];
  readonly stages: readonly IntakeStageView[];
}

export interface IntakeCatalog {
  readonly guide: GuideView | null;
  readonly workspaces: readonly IntakeWorkspaceView[];
  readonly sessions: readonly IntakeSessionView[];
  readonly bots: readonly IntakeBotView[];
  readonly defaultModel: IntakeModelRef | null;
  readonly modelNote: string;
  readonly warnings: readonly string[];
  readonly empty: boolean;
}

/** Read-only recovery payload for `GET /onboarding-phase1-project/latest`. */
export interface IntakeLatestView {
  readonly latest: {
    readonly clientRequestId: string;
    readonly status: IntakeLatestStatus;
    readonly updatedAt: string;
    readonly analysis: IntakeAnalysisResult | null;
    readonly result: IntakeCommitResult | null;
    readonly progress?: IntakeProgressView | null;
  } | null;
}

export interface IntakeDraftInput {
  readonly name: unknown;
  readonly goalText?: unknown;
  readonly selectedSessionIds?: unknown;
  readonly sessionBots?: unknown;
  readonly pmSessionHostId?: unknown;
  readonly confirmPmHandover?: unknown;
}
