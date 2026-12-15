/**
 * Browser-side API client for `/superfish/api/*`.
 *
 * Every call still asks the host for fresh truth (`cache: 'no-store'`), but the
 * transport layer is now hardened:
 *  - `AbortController` timeout guard (12s interactive / 45s long-running),
 *  - GET single-flight de-duplication (concurrent identical reads share one call),
 *  - successful GETs are mirrored into the module SWR cache, so any surface can
 *    hydrate its first frame from memory,
 *  - successful writes invalidate exactly the affected resource domain.
 * `init.timeoutMs` is an optional, fully backward-compatible extension.
 */

import {
  invalidateSuperfishByMutation,
  peekSuperfishInflight,
  releaseSuperfishInflight,
  resolveSuperfishTimeoutMs,
  trackSuperfishInflight,
  writeSuperfishCache,
} from "./cache.ts";

export interface ApiEnvelope<T> {
  readonly ok: boolean;
  readonly data: T | null;
  readonly error: { readonly code: string; readonly message: string } | null;
  readonly meta: { readonly ts: string; readonly durationMs: number };
}

export interface DbHealthDto {
  readonly db: "control" | "memory" | "corpus";
  readonly ok: boolean;
  readonly version: number;
  readonly migrationsApplied: number;
  readonly journalMode: string;
  readonly foreignKeys: boolean;
  readonly detail: string;
}

export interface HealthDto {
  readonly ok: boolean;
  readonly edition: string;
  readonly dataDir: string;
  readonly checkedAt: string;
  readonly databases: {
    readonly control: DbHealthDto;
    readonly memory: DbHealthDto;
    readonly corpus: DbHealthDto;
  };
  readonly hostServices: ReadonlyArray<{ readonly name: string; readonly present: boolean }>;
  readonly toolsProbe: {
    readonly state: "ok" | "unavailable" | "error";
    readonly count: number;
    readonly reason: string | null;
  };
  readonly corpusMissingOnBoot?: boolean;
  readonly storageLocations?: StorageLocationsConfigDto;
}

export interface OverviewDto {
  readonly schemaEdition: string;
  readonly dataDir: string;
  readonly flagshipBot: { readonly botId: string; readonly name: string } | null;
  readonly counts: {
    readonly projects: number;
    readonly streams: number;
    readonly docs: number;
    readonly bots: number;
    readonly functions: number;
    readonly functionSteps: number;
    readonly functionCases: number;
    readonly sessions: number;
    readonly activeSessions: number;
    readonly events: number;
    readonly audits: number;
    readonly memories: number;
    readonly vaultDocs: number;
    readonly vaultBrokenLinks: number;
    readonly readyDecisions: number;
    readonly brewingDecisions: number;
    readonly executors: number;
  };
}

export interface DoctorDto {
  readonly ok: boolean;
  readonly checkedAt: string;
  readonly databases: {
    readonly control: DbHealthDto;
    readonly memory: DbHealthDto;
    readonly corpus: DbHealthDto;
  };
  readonly hashCaliber: {
    readonly ok: boolean;
    readonly contentVectorOk: boolean;
    readonly bodyVectorOk: boolean;
  };
  readonly eventChain: {
    readonly ok: boolean;
    readonly total: number;
    readonly verified: number;
    readonly headSeq: number;
    readonly firstBrokenSeq: number | null;
    readonly reason: string | null;
  };
  readonly etlReceiptPresent: boolean;
  readonly notes: readonly string[];
  readonly corpusFtsOk?: boolean;
  readonly corpusDegradedCount?: number;
  readonly storageReconcile?: StorageReconcileReportDto | null;
}

export interface HonestProgressDto {
  readonly state: "not_started" | "in_progress" | "done";
  readonly label: string;
  readonly fraction: number | null;
  readonly totalLeaves: number;
  readonly doneLeaves: number;
  readonly activeLeaves: number;
  readonly blockedLeaves: number;
}

export interface ProjectRootDto {
  readonly rootId: string;
  readonly projectId: string;
  readonly streamId: string | null;
  readonly streamName: string | null;
  readonly path: string;
  readonly label: string;
  readonly addedBy: string;
  readonly createdAt: string;
}

export interface ProjectKeyResultDto {
  readonly krId: string;
  readonly projectId: string;
  readonly streamId: string | null;
  readonly streamName: string | null;
  readonly title: string;
  readonly acceptance: string;
  readonly status: "pending" | "in_progress" | "at_risk" | "achieved";
  readonly ownerBotId: string | null;
  readonly ownerBotName: string | null;
  readonly progressPct: number;
  readonly updatedBy: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface QuestionTicketDto {
  readonly ticketId: string;
  readonly projectId: string | null;
  readonly projectName: string | null;
  readonly streamId: string | null;
  readonly streamName: string | null;
  readonly sourceSessionUid: string | null;
  readonly sourceHostSessionId: string;
  readonly sourceBotId: string | null;
  readonly sourceBotName: string | null;
  readonly leaderBotId: string | null;
  readonly leaderBotName: string | null;
  readonly leaderSessionUid: string | null;
  readonly dshCallId: string | null;
  readonly questions: ReadonlyArray<{
    readonly id: string;
    readonly question: string;
    readonly header?: string;
    readonly options?: ReadonlyArray<{ readonly label: string; readonly description?: string }>;
    readonly multiSelect?: boolean;
  }>;
  readonly status: "routed_to_leader" | "escalated_to_pm" | "awaiting_human" | "answered" | "aborted" | "timed_out";
  readonly handledByKind: string | null;
  readonly handledById: string | null;
  readonly leaderContext: string;
  readonly recommendation: string;
  readonly answers: ReadonlyArray<{ readonly id: string; readonly selected: readonly string[]; readonly custom?: string }> | null;
  readonly createdAt: string;
  readonly resolvedAt: string | null;
}

export interface ProjectSummaryDto {
  readonly projectId: string;
  readonly key: string;
  readonly name: string;
  readonly type: "code" | "content" | "ops" | "mixed";
  readonly contentKind: "video" | "article" | null;
  readonly status: "active" | "paused" | "archived";
  readonly rootPath: string | null;
  readonly roots: readonly ProjectRootDto[];
  readonly defaultBotId: string | null;
  readonly defaultBotName: string | null;
  readonly leaderQuestionIntercept: boolean;
  readonly streamCount: number;
  readonly activeSessionCount: number;
  readonly docCount: number;
  readonly keyResultCount: number;
  readonly openHumanQuestions: number;
  readonly progress: HonestProgressDto;
  readonly updatedAt: string;
}

export interface DeleteProjectResultDto {
  readonly projectId: string;
  readonly key: string;
  readonly name: string;
  readonly detachedSessions: number;
  readonly removedStreams: number;
  readonly detachedDocs: number;
  readonly removedRoots: number;
  readonly removedKeyResults: number;
  readonly archivedRooms: number;
  readonly detachedTickets: number;
}

export interface StreamDto {
  readonly streamId: string;
  readonly projectId: string;
  readonly key: string;
  readonly name: string;
  readonly description: string;
  readonly status: "active" | "archived";
  readonly leaderBotId: string | null;
  readonly leaderBotName: string | null;
  readonly leaderSessionUid: string | null;
  readonly progressWeight: number | null;
  readonly weightUpdatedAt: string | null;
  readonly weightUpdatedBy: string | null;
  readonly sessionCount: number;
  readonly progress: HonestProgressDto;
  readonly createdAt: string;
}

export interface DocRecordDto {
  readonly docId: string;
  readonly projectId: string | null;
  readonly scopeKind: string;
  readonly scopeId: string;
  readonly path: string;
  readonly title: string;
  readonly kind: string;
  readonly version: number;
  readonly sha256: string;
  readonly status: "active" | "removed";
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface TimelineMeasureDto {
  readonly progress: number;
  readonly status: string;
  readonly totalLeaves: number;
  readonly parts: {
    readonly done: { readonly fraction: number; readonly leaves: number; readonly titles: readonly string[] };
    readonly active: { readonly fraction: number; readonly leaves: number; readonly titles: readonly string[] };
    readonly pending: { readonly fraction: number; readonly leaves: number; readonly titles: readonly string[] };
    readonly blocked: { readonly fraction: number; readonly leaves: number; readonly titles: readonly string[] };
  };
}

export interface SessionDto {
  readonly sessionUid: string;
  readonly host: string;
  readonly sessionId: string;
  readonly botId: string;
  readonly botName: string;
  readonly projectId: string | null;
  readonly projectKey: string | null;
  readonly streamId: string | null;
  readonly parentSessionUid: string | null;
  readonly cwd: string | null;
  readonly title: string | null;
  readonly status: "opening" | "active" | "idle" | "closed" | "lost";
  readonly timelineSummary: TimelineMeasureDto | null;
  readonly openedAt: string;
  readonly lastSeenAt: string | null;
  readonly closedAt: string | null;
}

export interface PresenceDto {
  readonly sessionUid: string;
  readonly hostSessionId: string;
  readonly projectId: string | null;
  readonly botId: string;
  readonly botName: string;
  readonly writeScopes: readonly string[];
  readonly activeFiles: readonly string[];
  readonly status: "active" | "idle" | "ended";
  readonly lastActivityAt: string;
  readonly updatedAt: string;
}

export interface ScopeOverlapDto {
  readonly sessionA: string;
  readonly sessionB: string;
  readonly scopeA: string;
  readonly scopeB: string;
  readonly reason: string;
}

export interface RoomDto {
  readonly roomId: string;
  readonly projectId: string | null;
  readonly name: string;
  readonly topic: string;
  readonly status: "active" | "archived";
  readonly messageCount: number;
  readonly lastMessageAt: string | null;
  readonly createdBy: string;
  readonly createdAt: string;
}

export type ProjectMemberRole = "pm" | "leader" | "worker";
export type ProjectMemberStatus = "active" | "inactive";

export interface ProjectMembershipDto {
  readonly membershipId: string;
  readonly projectId: string;
  readonly streamId: string | null;
  readonly streamName: string | null;
  readonly botId: string;
  readonly botName: string;
  readonly role: ProjectMemberRole;
  readonly sessionUid: string | null;
  readonly hostSessionId: string | null;
  readonly sessionTitle: string | null;
  readonly sessionStatus: SessionDto["status"] | null;
  readonly presetId: string;
  readonly title: string;
  readonly status: ProjectMemberStatus;
  readonly assignedBy: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly archived?: boolean;
}

export type GoalProposalStatus = "proposed" | "approved" | "rejected" | "superseded" | "withdrawn";

export interface GoalProposalDto {
  readonly proposalId: string;
  readonly projectId: string;
  readonly baseDocId: string | null;
  readonly baseVersion: number;
  readonly title: string;
  readonly proposedContent: string;
  readonly rationale: string;
  readonly sourceMessageId: string | null;
  readonly proposedByKind: "bot" | "human" | "panel";
  readonly proposedById: string;
  readonly status: GoalProposalStatus;
  readonly appliedDocId: string | null;
  readonly decidedBy: string | null;
  readonly decidedAt: string | null;
  readonly decisionNote: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type RoomMessageDeliveryStatus =
  | "recorded"
  | "pending"
  | "queued"
  | "delivered"
  | "partial"
  | "skipped"
  | "failed"
  | "unavailable";

export type SteeringTargetDeliveryStatus = "queued" | "delivered" | "unavailable" | "failed" | "skipped";

/** One image attached to a steering-room message (`dataUrl` is a `data:image/...` URL). */
export interface RoomMessageAttachmentDto {
  readonly id: string;
  readonly name: string;
  readonly mime: string;
  readonly size: number;
  readonly dataUrl: string;
}

export interface RoomMessageDto {
  readonly messageId: string;
  readonly roomId: string;
  readonly sessionUid: string | null;
  readonly botId: string | null;
  readonly botName: string | null;
  readonly actor: string;
  readonly kind: "broadcast" | "handoff" | "status" | "decision";
  readonly body: string;
  readonly refs: readonly string[];
  readonly attachments?: readonly RoomMessageAttachmentDto[];
  readonly threadId?: string | null;
  readonly hopCount?: number;
  readonly mentions?: readonly string[];
  readonly deliveryStatus?: RoomMessageDeliveryStatus;
  readonly deliveryDetail?: Record<string, unknown>;
  readonly createdAt: string;
}

export interface SteeringTargetReceiptDto {
  readonly membershipId: string;
  readonly botId: string;
  readonly botName: string;
  readonly role: ProjectMemberRole;
  readonly hostSessionId: string | null;
  readonly autoSpawned: boolean;
  readonly status: SteeringTargetDeliveryStatus;
  readonly code?: string;
  readonly reason?: string;
  readonly requestId?: string;
  /** ISO time when the host accepted the prompt into the Session inbox. */
  readonly acceptedAt?: string;
  /** ISO time when SuperFish observed the target Session actually consume/complete the turn. */
  readonly confirmedAt?: string;
}

export interface ProjectRosterDto {
  readonly projectId: string;
  readonly projectKey: string;
  readonly projectName: string;
  readonly memberships: readonly ProjectMembershipDto[];
  readonly streams: readonly StreamDto[];
  readonly goalProposals: readonly GoalProposalDto[];
  readonly steeringRoom: RoomDto | null;
  readonly steeringMessages: readonly RoomMessageDto[];
}

export interface ProjectPatrolReportDto {
  readonly projectId: string;
  readonly projectName: string;
  readonly overallProgress: HonestProgressDto;
  readonly streams: ReadonlyArray<{
    readonly streamId: string;
    readonly name: string;
    readonly leaderBotName: string | null;
    readonly weight: number | null;
    readonly progress: HonestProgressDto;
    readonly sessionCount: number;
    readonly openTickets: number;
    readonly alert: string | null;
  }>;
  readonly awaitingHumanTickets: number;
  readonly routedLeaderTickets: number;
  readonly keyResultsSummary: {
    readonly total: number;
    readonly achieved: number;
    readonly atRisk: number;
  };
}

export interface ProjectDetailDto {
  readonly project: ProjectSummaryDto;
  readonly goalDoc: (DocRecordDto & {
    readonly content: string;
    readonly versions: readonly DocRecordDto[];
  }) | null;
  readonly roots: readonly ProjectRootDto[];
  readonly keyResults: readonly ProjectKeyResultDto[];
  readonly streams: readonly StreamDto[];
  readonly docs: readonly DocRecordDto[];
  readonly sessions: readonly SessionDto[];
  readonly timelines: ReadonlyArray<{
    readonly linkId: string;
    readonly dshSessionId: string;
    readonly dshTreeId: string;
    readonly treeTitle: string;
    readonly metrics: TimelineMeasureDto | null;
    readonly syncedAt: string;
  }>;
  readonly presence: readonly PresenceDto[];
  readonly scopeOverlaps: readonly ScopeOverlapDto[];
  readonly rooms: readonly RoomDto[];
  readonly steeringRoom: RoomDto | null;
  readonly questionTickets: readonly QuestionTicketDto[];
  readonly memberships?: readonly ProjectMembershipDto[];
  readonly goalProposals?: readonly GoalProposalDto[];
}

export interface BotBriefDto {
  readonly botId: string;
  readonly name: string;
  readonly isFlagship: boolean;
  readonly status: string;
}

export interface DocContentDto {
  readonly doc: DocRecordDto;
  readonly content: string;
  readonly diff?: ReadonlyArray<{ readonly kind: "same" | "add" | "remove"; readonly text: string }>;
}

export interface BotVersionDto {
  readonly versionId: string;
  readonly botId: string;
  readonly version: number;
  readonly promptDocId: string | null;
  readonly promptText: string;
  readonly whenText: string;
  readonly expectedText: string;
  readonly avoidText: string;
  readonly avoidFrozen: boolean;
  readonly createdBy: string;
  readonly createdAt: string;
}

export interface BotWriterDto {
  readonly writerId: string;
  readonly botId: string;
  readonly sessionUid: string;
  readonly hostSessionId: string | null;
  readonly status: "active" | "transferred_out";
  readonly acquiredAt: string;
  readonly expiresAt: string | null;
}

export interface FunctionBriefDto {
  readonly functionId: string;
  readonly slug: string;
  readonly name: string;
  readonly summary: string;
  readonly level: "L1" | "L2" | "L3";
  readonly status: "draft" | "review" | "published" | "blocked" | "deprecated" | "retired";
  readonly revision: number;
  readonly failureStreak: number;
  readonly stepCount: number;
  readonly caseCount: number;
  readonly mountedBotCount: number;
  readonly totalMountedEver: number;
  readonly unmountCount: number;
  readonly executionCount: number;
  readonly successCount: number;
  readonly updatedAt: string;
}

export interface BotDetailDto extends BotBriefDto {
  readonly roleKey: string | null;
  readonly scopeKind: "project" | "org";
  readonly scopeId: string;
  readonly personaRef: string | null;
  readonly memoryScope: string | null;
  readonly status: "active" | "paused" | "retired";
  readonly activeVersion: number;
  readonly avoidFrozen: boolean;
  readonly avoidFrozenAt: string | null;
  readonly avoidFrozenBy: string | null;
  readonly owner: string | null;
  readonly createdAt: string;
  readonly currentVersion: BotVersionDto | null;
  readonly activeWriter: BotWriterDto | null;
  readonly mountedFunctions: readonly FunctionBriefDto[];
}

export type FunctionRevisionStatusDto =
  | "draft"
  | "proposed"
  | "admitted"
  | "published"
  | "superseded"
  | "rolled_back"
  | "rejected"
  | "withdrawn";

export type FunctionProposalKindDto = "create" | "improve" | "deprecate" | "merge";

export interface FunctionStepDto {
  readonly stepId: string;
  readonly revisionId?: string;
  readonly ordinal: number;
  readonly title: string;
  readonly instruction: string;
  readonly acceptance: string;
  readonly evidenceRequired: boolean;
}

export interface FunctionStepDraftDto {
  readonly ordinal?: number;
  readonly title: string;
  readonly instruction: string;
  readonly acceptance: string;
  readonly evidenceRequired?: boolean;
}

export interface FunctionRevisionDto {
  readonly revisionId: string;
  readonly functionId: string;
  readonly revision: number;
  readonly status: FunctionRevisionStatusDto;
  readonly body: string;
  readonly covers?: readonly string[];
  readonly doesNotCover?: readonly string[];
  readonly whyChange?: string | null;
  readonly rootCause?: string | null;
  readonly gatesJson?: Readonly<Record<string, unknown>>;
  readonly predictionJson?: Readonly<Record<string, unknown>>;
  readonly observedJson?: Readonly<Record<string, unknown>>;
  readonly contextJson?: Readonly<Record<string, unknown>>;
  readonly utilityJson?: Readonly<Record<string, unknown>>;
  readonly memEntryId?: string | null;
  readonly admissionId?: string | null;
  readonly approvalId?: string | null;
  readonly proposedBy?: string;
  readonly createdBy?: string;
  readonly createdAt: string;
  readonly updatedAt?: string;
  readonly decidedBy?: string | null;
  readonly decidedAt?: string | null;
  readonly publishedAt?: string | null;
  readonly steps?: readonly FunctionStepDto[];
}

export interface MergeFunctionsPayload {
  readonly targetFunctionId: string;
  readonly sourceFunctionIds: readonly string[];
  readonly title?: string;
  readonly summary?: string;
  readonly body?: string;
  readonly steps?: readonly FunctionStepDraftDto[];
  readonly covers?: readonly string[];
  readonly doesNotCover?: readonly string[];
  readonly whyChange?: string;
  readonly predictionJson?: Readonly<Record<string, unknown>>;
  readonly targetStatus?: "published" | "proposed";
}

export interface MergeFunctionsResultDto {
  readonly target: FunctionDetailDto;
  readonly revision: FunctionRevisionDto;
  readonly deprecatedSourceIds: readonly string[];
  readonly copiedStepCount: number;
  readonly copiedCaseCount: number;
}

export interface PublishFunctionRevisionResultDto {
  readonly detail: FunctionDetailDto;
  readonly revision: FunctionRevisionDto;
}

export interface FunctionDetailDto {
  readonly functionId: string;
  readonly slug: string;
  readonly name: string;
  readonly summary: string;
  readonly level: "L1" | "L2" | "L3";
  readonly status: "draft" | "review" | "published" | "blocked" | "deprecated" | "retired";
  readonly revision: number;
  readonly currentRevisionId?: string | null;
  readonly covers: readonly string[];
  readonly doesNotCover: readonly string[];
  readonly skillRef: string | null;
  readonly originRoleKey: string | null;
  readonly ownerBotId?: string | null;
  readonly failureStreak: number;
  readonly blockedReason: string | null;
  readonly body: string;
  readonly steps: readonly FunctionStepDto[];
  readonly cases: ReadonlyArray<{
    readonly caseId: string;
    readonly kind: "golden" | "negative" | "calibration" | "regression";
    readonly sourceKind: string;
    readonly title: string;
    readonly expectedBehavior: string;
    readonly avoidBehavior: string;
    readonly status: string;
    readonly createdAt: string;
  }>;
  readonly mountedBots: ReadonlyArray<{ readonly botId: string; readonly name: string; readonly isFlagship: boolean }>;
  readonly revisions?: readonly FunctionRevisionDto[];
  readonly createdAt?: string;
  readonly updatedAt: string;
}

export interface DelegationPlanDto {
  readonly matched: boolean;
  readonly recommendedBot: {
    readonly botId: string;
    readonly name: string;
    readonly isFlagship: boolean;
    readonly score: number;
    readonly matchReasons: readonly string[];
  } | null;
  readonly candidates: ReadonlyArray<{
    readonly botId: string;
    readonly name: string;
    readonly score: number;
    readonly reasons: readonly string[];
  }>;
  readonly mountedFunctions: readonly FunctionBriefDto[];
  readonly handoffPrompt: string;
}

export interface MemoryEntryDto {
  readonly entryId: string;
  readonly scopeKind: string;
  readonly scopeId: string;
  readonly scopeDisplayName: string;
  readonly kind: string;
  readonly title: string;
  readonly body: string;
  readonly tags: readonly string[];
  readonly sourceRefs?: readonly unknown[];
  readonly trust?: string;
  readonly visibility?: string;
  readonly aiVisible: boolean;
  readonly status: string;
  readonly contentHash?: string;
  readonly confidence: number;
  readonly decayClass?: string;
  readonly supersedesEntryId?: string | null;
  readonly createdByKind?: string;
  readonly createdById?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly accessCount: number;
  readonly utility: {
    readonly uses: number;
    readonly successes: number;
    readonly failures: number;
    readonly failureStreak: number;
  };
}

export interface VaultDocSummaryDto {
  readonly docId: string;
  readonly rootFingerprint: string;
  readonly relPath: string;
  readonly title: string;
  readonly currentVersion: number;
  readonly presence: string;
  readonly aiVisible: boolean;
  readonly brokenLinkCount: number;
  readonly category?: string;
  readonly analysisSummary?: string;
  readonly updatedAt: string;
}

export interface VaultDocDetailDto extends VaultDocSummaryDto {
  readonly body: string;
  readonly frontmatter: Record<string, unknown>;
  readonly outgoingLinks: ReadonlyArray<{
    readonly linkId: string;
    readonly lineNo: number;
    readonly targetRaw: string;
    readonly resolution: string;
    readonly resolvedDocId: string | null;
  }>;
  readonly backlinks: ReadonlyArray<{
    readonly fromDocId: string;
    readonly fromTitle: string;
    readonly fromRelPath: string;
    readonly lineNo: number;
  }>;
}

export interface VaultBrokenLinkDto {
  readonly linkId: string;
  readonly docId: string;
  readonly docTitle: string;
  readonly docRelPath: string;
  readonly lineNo: number;
  readonly targetRaw: string;
  readonly resolution: "missing" | "ambiguous";
  readonly candidates: readonly string[];
}

export interface VaultImportBatchDto {
  readonly batchId: string;
  readonly sourceKind: string;
  readonly sourceLabel: string;
  readonly files: readonly string[];
  readonly docIds: readonly string[];
  readonly status: "committed" | "rolled_back";
  readonly createdBy: string;
  readonly createdAt: string;
  readonly rolledBackAt: string | null;
  readonly rollbackReason: string | null;
}

export interface SearchHitDto {
  readonly source: "memory" | "vault" | "corpus" | "live_session";
  readonly authoritative: boolean;
  readonly id: string;
  readonly title: string;
  readonly snippet: string;
  readonly scopeLabel: string;
  readonly aiVisible: boolean;
  readonly score: number;
  readonly provenanceKind: string;
}

export interface SearchResponseDto {
  readonly query: string;
  readonly total: number;
  readonly hits: readonly SearchHitDto[];
  readonly countsBySource: {
    readonly memory: number;
    readonly vault: number;
    readonly corpus: number;
    readonly liveSession: number;
  };
}

export interface CorpusNeighborSegmentDto {
  readonly id: number;
  readonly role: string;
  readonly loc: string;
  readonly occurredAt: string;
  readonly text: string;
}

export interface CorpusSegmentProvenanceMetaDto {
  readonly host?: string;
  readonly sessionId?: string;
  readonly sessionUid?: string | null;
  readonly title?: string | null;
  readonly loc?: string;
  readonly part?: number;
  readonly occurredAt?: string;
  readonly role?: string;
  readonly pointer?: string;
  readonly fullText?: string;
  readonly summary?: string;
  readonly contextBefore?: readonly CorpusNeighborSegmentDto[];
  readonly contextAfter?: readonly CorpusNeighborSegmentDto[];
  readonly projectId?: string | null;
  readonly botId?: string | null;
  readonly privacyTier?: string;
  readonly authoritative?: boolean;
}

export interface ProvenanceRefDto {
  readonly kind: string;
  readonly id: string;
  readonly title: string;
  readonly excerpt: string;
  readonly timestamp?: string | null;
  readonly meta?: Readonly<Record<string, unknown>>;
}

export interface ProvenanceEdgeDto {
  readonly rel: string;
  readonly direction: "upstream" | "downstream" | "related";
  readonly node: ProvenanceRefDto;
}

export interface ProvenanceGraphDto {
  readonly root: ProvenanceRefDto;
  readonly hop1: readonly ProvenanceEdgeDto[];
  readonly hop2: readonly ProvenanceEdgeDto[];
}

export interface PreflightCheckDto {
  readonly passed: boolean;
  readonly structureOk: boolean;
  readonly sizeOk: boolean;
  readonly conflictCount: number;
  readonly conflictSummary: string | null;
  readonly replayTotalCases: number;
  readonly replayPassedCases: number;
  readonly replayFailedTitles: readonly string[];
  readonly coldStart: boolean;
  readonly rateLimited?: boolean;
  readonly snoozed?: boolean;
  readonly snoozedAt?: string | null;
  readonly replayUnverifiedCount?: number;
  readonly replayNote?: string | null;
  readonly blockingReason: string | null;
}

export interface HumanStoryCardDto {
  readonly headline: string;
  readonly originStory: string;
  readonly evidenceBasis: string;
  readonly proposedTitle: string;
  readonly proposedBody: string;
  readonly impactSummary: string;
  readonly safetyBadge: string;
  readonly preflightBadge?: string;
  readonly preflightSummary?: string;
  readonly coldStartNote: string | null;
  readonly provenanceKind: "admission" | "memory" | "function" | "vault_doc";
  readonly provenanceId: string;
}

export interface DecisionProposalDto {
  readonly proposalId: string;
  readonly scopeId: string;
  readonly kind: "rule" | "lesson" | "procedure" | "preference";
  readonly riskTier: "low" | "medium" | "high";
  readonly title: string;
  readonly body: string;
  readonly status: "proposed" | "admitted" | "rejected" | "published" | "withdrawn";
  readonly readyState: "brewing" | "ready" | "decided" | "archived";
  readonly coldStart: boolean;
  readonly preflight: PreflightCheckDto | null;
  readonly storyCard: HumanStoryCardDto;
  readonly editCount: number;
  readonly adoptedEditId: string | null;
  readonly publishedEntryId: string | null;
  readonly tags?: readonly string[];
  readonly supersedesEntryId?: string | null;
  readonly proposedBy: string;
  readonly proposedAt: string;
  readonly decidedBy: string | null;
  readonly decidedAt: string | null;
  /** v2.9: optional "录入说明" saved on adoption (appended to the published memory body). */
  readonly admissionNote?: string | null;
  /** v2.9: owner-authorized AI delegation state for this admission. */
  readonly aiDelegation?: AiDelegationDto | null;
}

export interface AiDelegationDto {
  readonly authorizationId: string;
  readonly status: "pending" | "done" | "failed";
  readonly taskId: string;
  readonly requestedAt: string;
  readonly authorizedBy?: string | null;
  readonly authorizedByKind?: string | null;
  readonly onBehalfOf?: string | null;
  readonly recordedBy?: string | null;
  readonly decision?: "adopt" | "reject" | null;
  readonly reason?: string | null;
  readonly confidence?: number | null;
  readonly modelUsed?: string | null;
  readonly decidedAt?: string | null;
  readonly error?: string | null;
}

export interface PendingApprovalCardDto {
  readonly approvalId: string;
  readonly subjectKind: string;
  readonly subjectId: string;
  readonly headline: string;
  readonly requestedBy: string;
  readonly requestedAt: string;
  readonly note: string;
}

export type AnalysisGroupKindDto =
  | "vault_analysis"
  | "corpus_triage"
  | "corpus_distill"
  | "memory_consolidate";

export interface AnalysisBatchDto {
  readonly batchId: string;
  readonly groupKind: AnalysisGroupKindDto;
  readonly stage: number;
  readonly cursorStart: number;
  readonly cursorEnd: number;
  readonly itemCount: number;
  readonly status: "queued" | "running" | "done" | "failed";
  readonly keptCount: number;
  readonly junkCount: number;
  readonly proposalsCreated: number;
  readonly processedCount: number;
  readonly phase: "queued" | "running_llm" | "reporting" | "done" | "failed" | "aborted";
  readonly currentLabel: string;
  readonly modelUsed: string;
  readonly errorMessage: string | null;
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
  readonly classificationsSaved?: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface LlmModelCatalogItemDto {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly ref: string;
}

export interface LlmProviderCatalogDto {
  readonly id: string;
  readonly name: string;
  readonly models: readonly LlmModelCatalogItemDto[];
}

export interface LlmModelsCatalogDto {
  readonly defaultSelection: { readonly provider: string; readonly model: string } | null;
  readonly providers: readonly LlmProviderCatalogDto[];
}

export interface SyncHostSessionsDto {
  readonly synced: number;
  readonly skippedArchived: number;
  readonly skippedSubagentOrBlank: number;
}

export interface AnalysisOverviewDto {
  readonly vaultTotalDocs: number;
  readonly vaultAnalyzedDocs: number;
  readonly corpusTotalSegments: number;
  readonly corpusTriagedSegments: number;
  readonly corpusHighValueSegments: number;
  readonly corpusJunkSegments: number;
  readonly analystSessionsExcluded: number;
  readonly recentBatches: readonly AnalysisBatchDto[];
}

export interface HumanSignalDto {
  readonly signalId: string;
  readonly kind: "edit_diff" | "reject_reason" | "snooze" | "case_tag" | "outcome_ack";
  readonly targetKind: string;
  readonly targetId: string;
  readonly actor: string;
  readonly summary: string;
  readonly distilledStatus: "pending" | "distilled" | "skipped";
  readonly distilledCaseId: string | null;
  readonly createdAt: string;
}

export interface EvolutionMetricsDto {
  readonly readyCount: number;
  readonly brewingCount: number;
  readonly adoptedTotal: number;
  readonly editAdoptedTotal: number;
  readonly rejectedTotal: number;
  readonly signalsDistilled: number;
  readonly activeCases: number;
}

export interface EvolutionInboxDto {
  readonly ready: readonly DecisionProposalDto[];
  readonly brewing: readonly DecisionProposalDto[];
  readonly highRiskApprovals: readonly PendingApprovalCardDto[];
  readonly metrics: EvolutionMetricsDto;
  readonly recentSignals: readonly HumanSignalDto[];
  readonly analysisOverview: AnalysisOverviewDto;
  readonly maxReadyPerScope: number;
}

export interface AiTaskDto {
  readonly taskId: string;
  readonly kind: string;
  readonly scope: string;
  readonly status: "queued" | "running" | "parked" | "done" | "failed" | "expired";
  readonly estimateUnits: number;
  readonly actualUnits: number | null;
  readonly deciderId: string | null;
  readonly targetRef: string | null;
  readonly parkReason: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ExecutorDto {
  readonly executorId: string;
  readonly kind: "cli_codex" | "cli_kimi" | "cli_claude" | "cli_custom" | "channel_webhook";
  readonly name: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly cwdPolicy: "project_root" | "explicit" | "readonly";
  readonly capabilityTier: "local" | "remote" | "restricted";
  readonly enabled: boolean;
  readonly lastProbeStatus: "unknown" | "ready" | "unavailable";
  readonly lastProbeAt: string | null;
  readonly lastProbeDetail: string;
  readonly config: Record<string, unknown>;
}

export interface PolicyDto {
  readonly policyId: string;
  readonly subjectKind: "principal" | "citizen" | "bot" | "worker" | "plugin" | "panel";
  readonly subjectId: string;
  readonly capability: string;
  readonly scopeKind: string;
  readonly scopeId: string;
  readonly effect: "allow" | "deny";
  readonly grantedBy: string | null;
  readonly grantedAt: string;
  readonly revokedAt: string | null;
  readonly reason: string | null;
}

export interface AuditRowDto {
  readonly auditId: string;
  readonly ts: string;
  readonly actorKind: string;
  readonly actorId: string;
  readonly action: string;
  readonly targetKind: string;
  readonly targetId: string;
  readonly decision: "allow" | "deny";
  readonly reason: string;
  readonly onBehalfOf?: string | null;
  readonly recordedBy?: string | null;
  readonly delegationRef?: string | null;
}

export interface ExecutorDispatchResultDto {
  readonly ok: boolean;
  readonly code: string;
  readonly message: string;
  readonly approvalId?: string;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly dryRun?: boolean;
}

export interface AiBudgetDto {
  readonly scope: string;
  readonly limitUnits: number;
  readonly updatedAt: string;
}

export interface DeciderDto {
  readonly deciderId: string;
  readonly kind: string;
  readonly tierTag: string;
  readonly targetKind: "model" | "impl";
  readonly targetRef: string;
  readonly enabled: boolean;
}

/**
 * Result of `DELETE /settings/deciders/:deciderId`.
 * The host row is removed after nulling the `sf_ai_tasks.decider_id` foreign key,
 * so `removedAiTaskBindings` reports how many queued/historical tasks were unbound.
 * Fields stay optional: the route is owned by the backend line, and the console
 * only needs `ok` plus a friendly 409 message.
 */
export interface DeleteDeciderResultDto {
  readonly deciderId?: string;
  readonly removedAiTaskBindings?: number;
  readonly deletedAt?: string;
}

export type BackupCorpusVolumeSummaryDto = Pick<
  CorpusVolumeDto,
  "volumeId" | "fileName" | "sha256" | "status"
>;

export interface BackupManifestDto {
  readonly backupId: string;
  readonly backupDir: string;
  readonly createdAt: string;
  readonly mode?: "fast" | "full";
  readonly includeCorpus?: boolean;
  readonly skippedDatabases?: readonly string[];
  readonly corpusDbPath?: string | null;
  readonly corpusVolumesSummary?: readonly BackupCorpusVolumeSummaryDto[];
  readonly files: ReadonlyArray<{
    readonly name: string;
    readonly sizeBytes: number;
    readonly sha256: string;
  }>;
}

// ── v2.5 Corpus v3 & Managed Storage Location DTOs (Pure TS, zero Node imports) ──

export type CorpusAdapterIdDto =
  | "dsh"
  | "workbuddy"
  | "antigravity"
  | "zcode"
  | "codex"
  | "claude"
  | "cli_executor"
  | "protocol_bot"
  | "im_channel";

export type CorpusChannelKindDto =
  | "host_native"
  | "cli_executor"
  | "protocol_bot"
  | "im_channel";

export type CorpusPrivacyTierDto =
  | "owner_private"
  | "project_shared"
  | "external_shared";

export type CorpusVolumeStatusDto = "active" | "sealed" | "missing" | "corrupted";

export type CorpusAdapterStateDto =
  | "idle"
  | "watching"
  | "backfilling"
  | "unavailable"
  | "error";

export type CorpusAccessActionDto =
  | "search"
  | "read"
  | "triage_pull"
  | "distill_pull"
  | "inject"
  | "provenance"
  | "export";

export type CorpusIngestTokenChannelKindDto =
  | "protocol_bot"
  | "im_channel"
  | "cli_executor";

export interface CorpusTieringConfigDto {
  readonly hotRetentionDays: number;
  readonly hotMaxBytes: number;
  readonly toolSummaryRetentionDays: number;
  readonly includeReasoning: boolean;
}

export interface CorpusVolumeDto {
  readonly volumeId: string;
  readonly label: string;
  readonly fileName: string;
  readonly absPath: string;
  readonly status: CorpusVolumeStatusDto;
  readonly minOccurredAt: string | null;
  readonly maxOccurredAt: string | null;
  readonly sessionCount: number;
  readonly segmentCount: number;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly sealedAt: string;
  readonly checkedAt: string;
}

export interface BackfillProgressDto {
  readonly running: boolean;
  readonly totalFiles: number;
  readonly processedFiles: number;
  readonly totalSegmentsAdded: number;
  readonly currentAdapter: CorpusAdapterIdDto | null;
  readonly currentFile: string | null;
  readonly startedAt: string | null;
  readonly updatedAt: string | null;
  readonly lastCompletedAt: string | null;
  readonly lastError: string | null;
}

export interface CorpusAdapterBaseDto {
  readonly displayName: string;
  readonly enabled: boolean;
  readonly sessionsTracked: number;
  readonly segmentsIngested: number;
  readonly lastSyncAt: string | null;
  readonly lastError: string | null;
}

export interface CorpusAdapterStatusDto extends CorpusAdapterBaseDto {
  readonly adapterId: CorpusAdapterIdDto;
  readonly channelKind: CorpusChannelKindDto;
  readonly detectedPaths: readonly string[];
  readonly status: CorpusAdapterStateDto;
  readonly degradedCount: number;
  readonly backfillProgress: BackfillProgressDto | null;
}

export interface CorpusStorageOverviewDto {
  readonly corpusRoot: string;
  readonly hotDbPath: string;
  readonly hotDbBytes: number;
  readonly hotMaxBytes: number;
  readonly hotUsageRatio: number;
  readonly dialogueSegments: number;
  readonly toolSummarySegments: number;
  readonly totalSessions: number;
  readonly coldVolumes: readonly CorpusVolumeDto[];
  readonly missingVolumesCount: number;
  readonly degradedCount: number;
  readonly tombstonesCount: number;
  readonly tieringConfig: CorpusTieringConfigDto;
  readonly adapters: readonly CorpusAdapterStatusDto[];
  readonly backfill: BackfillProgressDto;
}

export interface CorpusAdapterPersistedStateDto extends CorpusAdapterBaseDto {
  readonly adapterId: string;
  readonly channelKind: string;
  readonly config: Record<string, unknown>;
  readonly status: string;
  readonly lastError: string;
  readonly updatedAt: string;
}

export interface CorpusBackfillTriggerResultDto {
  readonly triggered: boolean;
  readonly skippedReason?: string | null;
  readonly summary?: {
    readonly startedAt: string;
    readonly finishedAt: string;
    readonly skippedReason: string | null;
    readonly aborted: boolean;
    readonly totalSegmentsAdded: number;
    readonly totalDegraded: number;
  };
  readonly progress: BackfillProgressDto;
}

export interface FoldToolSummariesResultDto {
  readonly cutoffIso: string;
  readonly sessionsUpdated: number;
  readonly segmentsDeleted: number;
}

export interface RollColdVolumeResultDto {
  readonly rolled: boolean;
  readonly reason: string;
  readonly volume: CorpusVolumeDto | null;
  readonly sessionsMoved: number;
  readonly segmentsMoved: number;
  readonly hotDeletedSegments: number;
  readonly segmentsBeforeTotal?: number;
  readonly segmentsCopiedByKind?: {
    readonly dialogue: number;
    readonly toolSummary: number;
    readonly reasoning: number;
  };
  readonly hotRemainingSegments?: number;
  readonly foldedToolSummarySegments?: number;
  readonly conserved?: boolean;
  readonly conservationDetail?: string;
}

export type UpdateCorpusTieringResultDto =
  | CorpusTieringConfigDto
  | { readonly action: "fold_tools"; readonly result: FoldToolSummariesResultDto }
  | { readonly action: "roll_volume"; readonly result: RollColdVolumeResultDto };

export interface CorpusIngestTokenDto {
  readonly tokenId: string;
  readonly name: string;
  readonly botId: string | null;
  readonly channelKind: CorpusIngestTokenChannelKindDto;
  readonly allowedHosts: readonly string[];
  readonly tokenPrefix: string;
  readonly scopes: readonly string[];
  readonly enabled: boolean;
  readonly lastUsedAt: string | null;
  readonly createdAt: string;
  readonly revokedAt: string | null;
}

export interface CreatedCorpusIngestTokenDto extends CorpusIngestTokenDto {
  readonly plainToken: string;
}

export interface CorpusAccessLogDto {
  readonly accessId: string;
  readonly actorKind: string;
  readonly actorId: string;
  readonly botId: string | null;
  readonly sessionUid: string | null;
  readonly action: CorpusAccessActionDto;
  readonly targetKind: string;
  readonly targetRef: string;
  readonly privacyTier: CorpusPrivacyTierDto;
  readonly decision: "allow" | "deny";
  readonly reason: string;
  readonly createdAt: string;
}

export interface DeleteCorpusSessionResultDto {
  readonly host: string;
  readonly sessionId: string;
  readonly tombstoneId: string;
  readonly deletedSegments: number;
  readonly deletedSources: number;
  readonly deletedSessions: number;
}

export type ManagedStorageKindDto = "corpus" | "vault";

export interface StorageLocationsConfigDto {
  readonly schema: "superfish/storage-locations@1";
  readonly corpusRoot: string;
  readonly vaultRoot: string;
  readonly updatedAt: string;
  readonly updatedBy: string;
}

export type RelocationPhaseDto =
  | "idle"
  | "preflight"
  | "quiescing"
  | "copying"
  | "verifying"
  | "switching"
  | "cleanup"
  | "done"
  | "failed"
  | "aborted";

export type RelocationJobStatusDto = "running" | "done" | "failed" | "aborted";

export interface RelocationJobDto {
  readonly jobId: string;
  readonly kind: ManagedStorageKindDto;
  readonly sourcePath: string;
  readonly targetPath: string;
  readonly phase: RelocationPhaseDto;
  readonly status: RelocationJobStatusDto;
  readonly totalFiles: number;
  readonly copiedFiles: number;
  readonly verifiedFiles: number;
  readonly totalBytes: number;
  readonly copiedBytes: number;
  readonly percent: number;
  readonly currentFile: string | null;
  readonly cleanupSource: boolean;
  readonly startedAt: string;
  readonly updatedAt: string;
  readonly finishedAt: string | null;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
  readonly warnings: readonly string[];
}

export interface StorageLocationsOverviewDto {
  readonly locations: StorageLocationsConfigDto;
  readonly activeJob: RelocationJobDto | null;
  readonly history: readonly RelocationJobDto[];
}

export interface RelocationPreflightResultDto {
  readonly ok: boolean;
  readonly sourcePath: string;
  readonly targetPath: string;
  readonly targetExists: boolean;
  readonly targetNonEmpty: boolean;
  readonly totalFiles: number;
  readonly totalBytes: number;
  readonly requiredBytes: number;
  readonly availableBytes: number;
  readonly issues: readonly string[];
}

export interface StartStorageRelocationResultDto {
  readonly jobId: string;
  readonly job: RelocationJobDto;
}

export type DiskReconcileIssueCodeDto =
  | "vault_file_missing"
  | "vault_root_missing"
  | "corpus_hot_missing"
  | "corpus_volume_missing"
  | "corpus_source_deleted"
  | "corpus_blob_missing";

export interface DiskReconcileIssueDto {
  readonly issueId: string;
  readonly kind: ManagedStorageKindDto;
  readonly code: DiskReconcileIssueCodeDto;
  readonly severity: "info" | "warn" | "error";
  readonly targetId: string;
  readonly relPath: string;
  readonly absPath: string;
  readonly detail: string;
  readonly canRestoreFromSnapshot: boolean;
  readonly detectedAt: string;
}

export interface StorageReconcileReportDto {
  readonly checkedAt: string;
  readonly corpusRoot: string;
  readonly vaultRoot: string;
  readonly corpusHotPresent: boolean;
  readonly vaultRootPresent: boolean;
  readonly vaultMissingDocsCount: number;
  readonly corpusMissingVolumesCount: number;
  readonly corpusDeletedSourcesCount: number;
  readonly issues: readonly DiskReconcileIssueDto[];
}

export interface VaultMissingDocDto {
  readonly docId: string;
  readonly relPath: string;
  readonly title: string;
  readonly currentVersion: number;
  readonly missingSince: string | null;
  readonly hasSnapshot: boolean;
  readonly lastCheckedAt: string | null;
}

export interface StorageReconcileOverviewDto {
  readonly report: StorageReconcileReportDto;
  readonly missingVaultDocs: readonly VaultMissingDocDto[];
}

export interface RestoreMissingVaultDocResultDto {
  readonly ok: true;
  readonly docId: string;
  readonly relPath: string;
  readonly absPath: string;
  readonly restoredVersion: number;
  readonly sizeBytes: number;
  readonly rawSha256: string;
  readonly restoredBy: string;
  readonly restoredAt: string;
}

export interface ConfirmDeleteMissingVaultDocResultDto {
  readonly ok: true;
  readonly docId: string;
  readonly rootFingerprint: string;
  readonly relPath: string;
  readonly reason: string;
  readonly deletedBy: string;
  readonly tombstonedAt: string;
}

export interface RebindMissingVaultRootResultDto {
  readonly ok: true;
  readonly rootFingerprint: string;
  readonly newRootPath: string;
  readonly status: "active";
  readonly reboundBy: string;
  readonly reboundAt: string;
  readonly reconcileReport: StorageReconcileReportDto;
}

export interface PullAnalysisBatchRequestDto {
  readonly groupKind: AnalysisGroupKindDto;
  readonly batchSize?: number;
  readonly autoRun?: boolean;
  readonly analystSessionUid?: string | null;
  readonly order?: "newest" | "oldest";
  readonly includeSubagents?: boolean;
}

export interface PullAnalysisBatchResponseDto {
  readonly batch: AnalysisBatchDto;
  readonly items: ReadonlyArray<Record<string, unknown>>;
  readonly running?: boolean;
}

export interface SettingsOverviewDto {
  readonly prefs: {
    readonly quietMode: boolean;
    readonly autoAnswerQuestions: boolean;
    readonly themeMode: "auto" | "light" | "dark";
  };
  readonly budgets: readonly AiBudgetDto[];
  readonly deciders: readonly DeciderDto[];
  readonly executors: readonly ExecutorDto[];
  readonly policies: readonly PolicyDto[];
  readonly audits: readonly AuditRowDto[];
  readonly backups: readonly BackupManifestDto[];
}

// ── M5 Attention Queue & Unified Channel Notification DTOs ───────────────────

export type AttentionKindDto =
  | "stuck"
  | "ready"
  | "done"
  | "review"
  | "approval"
  | "alert"
  | "digest";

export type AttentionTargetKindDto = "human" | "bot" | "router" | "session" | "panel";

export type AttentionStatusDto =
  | "open"
  | "delivered"
  | "acked"
  | "snoozed"
  | "dismissed"
  | "escalated"
  | "expired"
  | "suppressed";

export type AttentionDeliveryModeDto = "immediate" | "digest" | "silent";

export interface AttentionItemDto {
  readonly attentionId: string;
  readonly kind: AttentionKindDto;
  readonly targetKind: AttentionTargetKindDto;
  readonly targetId: string;
  readonly sourceKind: string;
  readonly sourceId: string;
  readonly projectId: string | null;
  readonly priority: number;
  readonly status: AttentionStatusDto;
  readonly deliveryMode: AttentionDeliveryModeDto;
  readonly reason: string;
  readonly dedupKey: string;
  readonly dedupCount: number;
  readonly topicKey: string;
  readonly createdAt: string;
  readonly dueAt: string | null;
  readonly deliveredAt: string | null;
  readonly ackedAt: string | null;
  readonly expiresAt: string | null;
  readonly digestId: string | null;
}

export type NotificationStyleDto = "notify" | "direct";

export interface ChannelNotifyRequestDto {
  readonly channel?: string;
  readonly style?: NotificationStyleDto;
  readonly title: string;
  readonly content: string;
  readonly topicKey?: string;
  readonly projectKey?: string;
  readonly projectId?: string;
  readonly kind?: AttentionKindDto;
  readonly actorKind?: "human" | "principal" | "citizen" | "bot" | "worker" | "plugin" | "panel";
  readonly actor?: string;
  readonly humanApprovalId?: string;
  readonly humanConfirmed?: boolean;
  readonly dryRun?: boolean;
}

export interface ChannelDispatchResultDto {
  readonly ok: boolean;
  readonly code: string;
  readonly message: string;
  readonly channel: string;
  readonly style: NotificationStyleDto;
  readonly delivered: boolean;
  readonly attentionId?: string;
  readonly attentionStatus?: AttentionStatusDto;
  readonly deliveryMode?: AttentionDeliveryModeDto;
  readonly downgradeLevel?: number;
  readonly deduplicated?: boolean;
  readonly approvalId?: string;
  readonly policyLayer?: string;
  readonly externalMessageId?: string | null;
  readonly dryRun?: boolean;
}

// ── Phase C Cognitive Dual-Brain Graph & Memory Link DTOs ────────────────────

export type BrainGraphDepth = 1 | 2 | 3 | "all";
export type BrainGraphNodeKind = "vault_doc" | "function" | "memory";

export interface BrainGraphNodeDto {
  readonly id: string;
  readonly label: string;
  readonly kind: BrainGraphNodeKind;
  readonly groupKey: string;
  readonly colorTag: string;
  readonly degree: number;
  readonly hop: number;
  readonly meta: Readonly<Record<string, unknown>>;
}

export interface BrainGraphEdgeDto {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly rel: string;
  readonly weight: number;
  readonly dashed: boolean;
}

export interface BrainGraphSideDto {
  readonly nodes: readonly BrainGraphNodeDto[];
  readonly edges: readonly BrainGraphEdgeDto[];
  readonly availableTags: readonly string[];
  readonly depth: BrainGraphDepth;
  readonly totalNodesInDb: number;
  readonly truncated: boolean;
}

export interface DualBrainGraphDto {
  readonly human: BrainGraphSideDto;
  readonly ai: BrainGraphSideDto;
  readonly stats: {
    readonly humanTotalDocs: number;
    readonly humanTotalLinks: number;
    readonly humanTotalTags: number;
    readonly aiTotalFunctions: number;
    readonly aiPublishedFunctions: number;
    readonly aiTotalMemories: number;
    readonly aiTotalLinks: number;
  };
}

export interface VaultTagStatDto {
  readonly tag: string;
  readonly count: number;
  readonly sources: readonly ("frontmatter" | "inline")[];
}

export interface VaultTagBackfillDto {
  readonly docsScanned: number;
  readonly tagsInserted: number;
}

export interface BuildMemoryLinksBatchDto {
  readonly entriesScanned: number;
  readonly createdTotal: number;
  readonly byRel: {
    readonly supersedes: number;
    readonly provenance: number;
    readonly semantic: number;
    readonly same_scope: number;
  };
}

export type FetchResult<T> =
  | { readonly ok: true; readonly data: T; readonly durationMs: number; readonly ts: string }
  | { readonly ok: false; readonly code: string; readonly message: string; readonly detailData?: unknown };

/**
 * `RequestInit` plus an optional client-side timeout override.
 * The extra key is stripped before the request reaches `fetch()`.
 */
export interface FetchSuperfishInit extends RequestInit {
  readonly timeoutMs?: number;
}

export async function fetchSuperfish<T>(
  path: string,
  init?: FetchSuperfishInit,
): Promise<FetchResult<T>> {
  const { timeoutMs: explicitTimeoutMs, ...requestInit } = init ?? {};
  const method = (requestInit.method ?? "GET").toUpperCase();
  const isReadRequest = method === "GET";
  const externalSignal = requestInit.signal ?? null;
  // Sharing one promise is only safe for side-effect-free reads that the caller
  // does not intend to cancel individually.
  const dedupe = isReadRequest && externalSignal === null;

  if (dedupe) {
    const shared = peekSuperfishInflight<FetchResult<T>>(path);
    if (shared) return shared;
  }

  const task = (async (): Promise<FetchResult<T>> => {
    const result = await executeSuperfishRequest<T>(path, requestInit, explicitTimeoutMs);
    if (result.ok) {
      if (isReadRequest) {
        writeSuperfishCache<T>(path, {
          data: result.data,
          ts: result.ts,
          fetchedAt: Date.now(),
          durationMs: result.durationMs,
        });
      } else {
        invalidateSuperfishByMutation(path);
      }
    }
    return result;
  })();

  if (!dedupe) return task;

  trackSuperfishInflight(path, task);
  try {
    return await task;
  } finally {
    releaseSuperfishInflight(path, task);
  }
}

async function executeSuperfishRequest<T>(
  path: string,
  requestInit: RequestInit,
  explicitTimeoutMs?: number,
): Promise<FetchResult<T>> {
  const timeoutMs = resolveSuperfishTimeoutMs(path, explicitTimeoutMs);
  const externalSignal = requestInit.signal ?? null;
  const controller = new AbortController();
  let timedOut = false;

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  const onExternalAbort = (): void => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort();
    else externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }

  try {
    const res = await fetch(`/superfish/api${path}`, {
      ...requestInit,
      cache: "no-store",
      signal: controller.signal,
      headers: {
        accept: "application/json",
        ...(requestInit.headers ?? {}),
      },
    });
    const text = await res.text();
    let parsed: ApiEnvelope<T>;
    try {
      parsed = JSON.parse(text) as ApiEnvelope<T>;
    } catch {
      return {
        ok: false,
        code: `HTTP_${res.status}`,
        message: `非 JSON 响应 (HTTP ${res.status})`,
      };
    }
    if (!res.ok || !parsed.ok || parsed.data === undefined) {
      return {
        ok: false,
        code: parsed.error?.code ?? `HTTP_${res.status}`,
        message: parsed.error?.message ?? `请求失败 (HTTP ${res.status})`,
        ...(parsed.data !== null && parsed.data !== undefined ? { detailData: parsed.data } : {}),
      };
    }
    return {
      ok: true,
      data: parsed.data as T,
      durationMs: parsed.meta?.durationMs ?? 0,
      ts: parsed.meta?.ts ?? "",
    };
  } catch (err) {
    if (timedOut) {
      return { ok: false, code: "TIMEOUT", message: "请求超时，请点击重试" };
    }
    if (controller.signal.aborted) {
      return { ok: false, code: "ABORTED", message: "请求已取消" };
    }
    return {
      ok: false,
      code: "NETWORK_UNREACHABLE",
      message: err instanceof Error ? err.message : "无法连接到 SuperFish 宿主接口",
    };
  } finally {
    clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener("abort", onExternalAbort);
  }
}

type SuperfishFetcher = <T>(path: string, init?: FetchSuperfishInit) => Promise<FetchResult<T>>;

export function jsonRequestInit(
  body: unknown,
  method: "POST" | "PATCH" | "PUT" | "DELETE" = "POST",
): RequestInit {
  return {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

export interface SuperfishApiClient {
  getCorpusOverview(): Promise<FetchResult<CorpusStorageOverviewDto>>;
  triggerCorpusBackfill(
    adapterIds?: readonly CorpusAdapterIdDto[],
    options?: { readonly maxAgeDays?: number | null; readonly wait?: boolean },
  ): Promise<FetchResult<CorpusBackfillTriggerResultDto>>;
  updateCorpusAdapter(
    adapterId: CorpusAdapterIdDto,
    body: {
      readonly enabled?: boolean;
      readonly customPaths?: readonly string[];
      readonly displayName?: string;
      readonly channelKind?: CorpusChannelKindDto;
      readonly config?: Record<string, unknown>;
    },
  ): Promise<FetchResult<CorpusAdapterPersistedStateDto>>;
  updateCorpusTiering(
    body:
      | {
          readonly action?: "save";
          readonly hotRetentionDays?: number;
          readonly hotMaxBytes?: number;
          readonly toolSummaryRetentionDays?: number;
          readonly includeReasoning?: boolean;
          readonly actor?: string;
        }
      | {
          readonly action: "fold_tools";
          readonly toolSummaryRetentionDays?: number;
          readonly actor?: string;
        }
      | {
          readonly action: "roll_volume";
          readonly force?: boolean;
          readonly actor?: string;
        },
  ): Promise<FetchResult<UpdateCorpusTieringResultDto>>;
  listCorpusTokens(): Promise<FetchResult<readonly CorpusIngestTokenDto[]>>;
  createCorpusToken(body: {
    readonly name: string;
    readonly botId?: string | null;
    readonly channelKind?: CorpusIngestTokenChannelKindDto;
    readonly allowedHosts?: readonly string[];
    readonly scopes?: readonly string[];
    readonly actor?: string;
  }): Promise<FetchResult<CreatedCorpusIngestTokenDto>>;
  revokeCorpusToken(tokenId: string): Promise<FetchResult<CorpusIngestTokenDto>>;
  /** `DELETE /settings/deciders/:deciderId` — 409 `DECIDER_IN_USE` while a background task holds the route. */
  deleteDecider(deciderId: string): Promise<FetchResult<DeleteDeciderResultDto>>;
  listCorpusAccessLogs(
    limit?: number,
    filters?: {
      readonly actorId?: string;
      readonly botId?: string;
      readonly action?: CorpusAccessActionDto;
    },
  ): Promise<FetchResult<readonly CorpusAccessLogDto[]>>;
  deleteCorpusSession(
    host: string,
    sessionId: string,
    reason?: string,
  ): Promise<FetchResult<DeleteCorpusSessionResultDto>>;
  getStorageLocations(): Promise<FetchResult<StorageLocationsOverviewDto>>;
  preflightStorageRelocation(body: {
    readonly kind: ManagedStorageKindDto;
    readonly targetPath: string;
  }): Promise<FetchResult<RelocationPreflightResultDto>>;
  startStorageRelocation(body: {
    readonly kind: ManagedStorageKindDto;
    readonly targetPath: string;
    readonly cleanupSource?: boolean;
    readonly actor?: string;
  }): Promise<FetchResult<StartStorageRelocationResultDto>>;
  getStorageRelocationJob(jobId: string): Promise<FetchResult<RelocationJobDto>>;
  /** `force === true` asks the host to bypass its cached reconcile report (`?force=1`). */
  reconcileStorage(force?: boolean): Promise<FetchResult<StorageReconcileOverviewDto>>;
  restoreMissingVaultDoc(docId: string): Promise<FetchResult<RestoreMissingVaultDocResultDto>>;
  confirmDeleteMissingVaultDoc(
    docId: string,
    reason?: string,
  ): Promise<FetchResult<ConfirmDeleteMissingVaultDocResultDto>>;
  rebindMissingVaultRoot(body: {
    readonly rootFingerprint: string;
    readonly newRootPath: string;
    readonly actor?: string;
  }): Promise<FetchResult<RebindMissingVaultRootResultDto>>;
  pullAnalysisBatch(
    body: PullAnalysisBatchRequestDto,
  ): Promise<FetchResult<PullAnalysisBatchResponseDto>>;
  runBackup(options?: {
    readonly includeCorpus?: boolean;
    readonly actor?: string;
  }): Promise<FetchResult<BackupManifestDto>>;
  listAttentionItems(filters?: {
    readonly status?: AttentionStatusDto;
    readonly projectId?: string;
    readonly topicKey?: string;
    readonly limit?: number;
  }): Promise<FetchResult<readonly AttentionItemDto[]>>;
  ackAttentionItem(
    attentionId: string,
    actor?: string,
  ): Promise<FetchResult<AttentionItemDto>>;
  dismissAttentionItem(
    attentionId: string,
    actor?: string,
  ): Promise<FetchResult<AttentionItemDto>>;
  dispatchNotification(
    body: ChannelNotifyRequestDto,
  ): Promise<FetchResult<ChannelDispatchResultDto>>;
  getDualBrainGraph(params?: {
    readonly humanDepth?: BrainGraphDepth;
    readonly aiDepth?: BrainGraphDepth;
    readonly humanFocusId?: string | null;
    readonly aiFocusId?: string | null;
    readonly maxNodesPerSide?: number;
  }): Promise<FetchResult<DualBrainGraphDto>>;
  listVaultTags(limit?: number): Promise<FetchResult<readonly VaultTagStatDto[]>>;
  backfillVaultTags(): Promise<FetchResult<VaultTagBackfillDto>>;
  buildMemoryLinks(body?: {
    readonly scopeKind?: string;
    readonly scopeId?: string;
    readonly maxSemanticPerEntry?: number;
  }): Promise<FetchResult<BuildMemoryLinksBatchDto>>;
  createFunctionRevision(
    functionId: string,
    body: {
      readonly body: string;
      readonly steps?: readonly FunctionStepDraftDto[];
      readonly covers?: readonly string[];
      readonly doesNotCover?: readonly string[];
      readonly whyChange?: string;
      readonly rootCause?: string;
      readonly predictionJson?: Readonly<Record<string, unknown>>;
      readonly gatesJson?: Readonly<Record<string, unknown>>;
      readonly contextJson?: Readonly<Record<string, unknown>>;
      readonly proposalKind?: FunctionProposalKindDto;
    },
  ): Promise<FetchResult<FunctionRevisionDto>>;
  updateFunctionRevision(
    revisionId: string,
    patch: {
      readonly body?: string;
      readonly steps?: readonly FunctionStepDraftDto[];
      readonly covers?: readonly string[];
      readonly doesNotCover?: readonly string[];
      readonly whyChange?: string;
      readonly rootCause?: string;
      readonly predictionJson?: Readonly<Record<string, unknown>>;
      readonly gatesJson?: Readonly<Record<string, unknown>>;
      readonly contextJson?: Readonly<Record<string, unknown>>;
    },
  ): Promise<FetchResult<FunctionRevisionDto>>;
  submitFunctionRevision(revisionId: string): Promise<FetchResult<FunctionRevisionDto>>;
  publishFunctionRevision(
    revisionId: string,
    body?: { readonly approvalId?: string | null; readonly publishIntent?: "normal" | "deprecate" },
  ): Promise<FetchResult<PublishFunctionRevisionResultDto>>;
  mergeFunctions(
    body: MergeFunctionsPayload,
  ): Promise<FetchResult<MergeFunctionsResultDto>>;
  draftFunctionWithAi(
    functionId: string,
    body?: {
      readonly whyChange?: string;
      readonly memEntryIds?: readonly string[];
      readonly proposalKind?: FunctionProposalKindDto;
    },
  ): Promise<FetchResult<AiTaskDto>>;
  runAnalysisBatch(
    body: PullAnalysisBatchRequestDto,
  ): Promise<FetchResult<PullAnalysisBatchResponseDto>>;
}

export function createSuperfishApi(fetcher: SuperfishFetcher = fetchSuperfish): SuperfishApiClient {
  return {
    getCorpusOverview() {
      return fetcher<CorpusStorageOverviewDto>("/corpus/overview");
    },
    triggerCorpusBackfill(adapterIds, options) {
      return fetcher<CorpusBackfillTriggerResultDto>(
        "/corpus/backfill/trigger",
        jsonRequestInit({
          ...(adapterIds && adapterIds.length > 0 ? { adapterIds } : {}),
          ...(options?.maxAgeDays !== undefined ? { maxAgeDays: options.maxAgeDays } : {}),
          ...(options?.wait === true ? { wait: true } : {}),
        }),
      );
    },
    updateCorpusAdapter(adapterId, body) {
      return fetcher<CorpusAdapterPersistedStateDto>(
        `/corpus/adapters/${encodeURIComponent(adapterId)}`,
        jsonRequestInit(body),
      );
    },
    updateCorpusTiering(body) {
      return fetcher<UpdateCorpusTieringResultDto>(
        "/corpus/tiering",
        jsonRequestInit({ actor: "owner", ...body }),
      );
    },
    listCorpusTokens() {
      return fetcher<readonly CorpusIngestTokenDto[]>("/corpus/tokens");
    },
    createCorpusToken(body) {
      return fetcher<CreatedCorpusIngestTokenDto>(
        "/corpus/tokens",
        jsonRequestInit({ actor: "owner", ...body }),
      );
    },
    revokeCorpusToken(tokenId) {
      return fetcher<CorpusIngestTokenDto>(
        `/corpus/tokens/${encodeURIComponent(tokenId)}`,
        { method: "DELETE" },
      );
    },
    deleteDecider(deciderId) {
      return fetcher<DeleteDeciderResultDto>(
        `/settings/deciders/${encodeURIComponent(deciderId)}`,
        { method: "DELETE" },
      );
    },
    listCorpusAccessLogs(limit = 60, filters) {
      const qs = new URLSearchParams();
      if (Number.isFinite(limit) && limit > 0) qs.set("limit", String(Math.trunc(limit)));
      if (filters?.actorId) qs.set("actorId", filters.actorId);
      if (filters?.botId) qs.set("botId", filters.botId);
      if (filters?.action) qs.set("action", filters.action);
      const suffix = qs.toString();
      return fetcher<readonly CorpusAccessLogDto[]>(
        `/corpus/access-logs${suffix ? `?${suffix}` : ""}`,
      );
    },
    deleteCorpusSession(host, sessionId, reason) {
      return fetcher<DeleteCorpusSessionResultDto>(
        `/corpus/sessions/${encodeURIComponent(host)}/${encodeURIComponent(sessionId)}`,
        jsonRequestInit({ actor: "owner", ...(reason ? { reason } : {}) }, "DELETE"),
      );
    },
    getStorageLocations() {
      return fetcher<StorageLocationsOverviewDto>("/storage/locations");
    },
    preflightStorageRelocation(body) {
      return fetcher<RelocationPreflightResultDto>(
        "/storage/relocate/preflight",
        jsonRequestInit(body),
      );
    },
    startStorageRelocation(body) {
      return fetcher<StartStorageRelocationResultDto>(
        "/storage/relocate/start",
        jsonRequestInit({ actor: "owner", ...body }),
      );
    },
    getStorageRelocationJob(jobId) {
      return fetcher<RelocationJobDto>(`/storage/relocate/jobs/${encodeURIComponent(jobId)}`);
    },
    reconcileStorage(force = false) {
      return fetcher<StorageReconcileOverviewDto>(
        force ? "/storage/reconcile?force=1" : "/storage/reconcile",
      );
    },
    restoreMissingVaultDoc(docId) {
      return fetcher<RestoreMissingVaultDocResultDto>(
        `/storage/vault/missing/${encodeURIComponent(docId)}/restore`,
        jsonRequestInit({ actor: "owner" }),
      );
    },
    confirmDeleteMissingVaultDoc(docId, reason) {
      return fetcher<ConfirmDeleteMissingVaultDocResultDto>(
        `/storage/vault/missing/${encodeURIComponent(docId)}/confirm-delete`,
        jsonRequestInit({ actor: "owner", ...(reason ? { reason } : {}) }),
      );
    },
    rebindMissingVaultRoot(body) {
      return fetcher<RebindMissingVaultRootResultDto>(
        "/storage/vault/rebind-root",
        jsonRequestInit({ actor: "owner", ...body }),
      );
    },
    pullAnalysisBatch(body) {
      return fetcher<PullAnalysisBatchResponseDto>(
        "/analysis/batches/pull",
        jsonRequestInit(body),
      );
    },
    runBackup(options) {
      return fetcher<BackupManifestDto>(
        "/backup/run",
        jsonRequestInit({
          actor: options?.actor ?? "owner",
          ...(typeof options?.includeCorpus === "boolean"
            ? { includeCorpus: options.includeCorpus }
            : {}),
        }),
      );
    },
    listAttentionItems(filters) {
      const qs = new URLSearchParams();
      if (filters?.status) qs.set("status", filters.status);
      if (filters?.projectId) qs.set("projectId", filters.projectId);
      if (filters?.topicKey) qs.set("topicKey", filters.topicKey);
      if (typeof filters?.limit === "number" && Number.isFinite(filters.limit) && filters.limit > 0) {
        qs.set("limit", String(Math.trunc(filters.limit)));
      }
      const suffix = qs.toString();
      return fetcher<readonly AttentionItemDto[]>(`/attention${suffix ? `?${suffix}` : ""}`);
    },
    ackAttentionItem(attentionId, actor = "owner") {
      return fetcher<AttentionItemDto>(
        `/attention/${encodeURIComponent(attentionId)}/ack`,
        jsonRequestInit({ actor }),
      );
    },
    dismissAttentionItem(attentionId, actor = "owner") {
      return fetcher<AttentionItemDto>(
        `/attention/${encodeURIComponent(attentionId)}/dismiss`,
        jsonRequestInit({ actor }),
      );
    },
    dispatchNotification(body) {
      return fetcher<ChannelDispatchResultDto>(
        "/notify",
        jsonRequestInit({ actor: "owner", ...body }),
      );
    },
    getDualBrainGraph(params) {
      const qs = new URLSearchParams();
      if (params?.humanDepth !== undefined) qs.set("humanDepth", String(params.humanDepth));
      if (params?.aiDepth !== undefined) qs.set("aiDepth", String(params.aiDepth));
      if (params?.humanFocusId) qs.set("humanFocusId", params.humanFocusId);
      if (params?.aiFocusId) qs.set("aiFocusId", params.aiFocusId);
      if (typeof params?.maxNodesPerSide === "number" && Number.isFinite(params.maxNodesPerSide)) {
        qs.set("maxNodesPerSide", String(Math.trunc(params.maxNodesPerSide)));
      }
      const suffix = qs.toString();
      return fetcher<DualBrainGraphDto>(`/graph/dual-brain${suffix ? `?${suffix}` : ""}`);
    },
    listVaultTags(limit = 50) {
      const qs = new URLSearchParams();
      if (Number.isFinite(limit) && limit > 0) qs.set("limit", String(Math.trunc(limit)));
      const suffix = qs.toString();
      return fetcher<readonly VaultTagStatDto[]>(`/vault/tags${suffix ? `?${suffix}` : ""}`);
    },
    backfillVaultTags() {
      return fetcher<VaultTagBackfillDto>("/graph/backfill-tags", jsonRequestInit({ actor: "owner" }));
    },
    buildMemoryLinks(body) {
      return fetcher<BuildMemoryLinksBatchDto>(
        "/graph/build-links",
        jsonRequestInit({ actor: "owner", ...(body ?? {}) }),
      );
    },
    createFunctionRevision(functionId, body) {
      return fetcher<FunctionRevisionDto>(
        `/functions/${encodeURIComponent(functionId)}/revisions`,
        jsonRequestInit({ actor: "owner", ...body }),
      );
    },
    updateFunctionRevision(revisionId, patch) {
      return fetcher<FunctionRevisionDto>(
        `/functions/revisions/${encodeURIComponent(revisionId)}`,
        jsonRequestInit({ actor: "owner", ...patch }, "PATCH"),
      );
    },
    submitFunctionRevision(revisionId) {
      return fetcher<FunctionRevisionDto>(
        `/functions/revisions/${encodeURIComponent(revisionId)}/submit`,
        jsonRequestInit({ actor: "owner" }),
      );
    },
    publishFunctionRevision(revisionId, body) {
      return fetcher<PublishFunctionRevisionResultDto>(
        `/functions/revisions/${encodeURIComponent(revisionId)}/publish`,
        jsonRequestInit({ actor: "owner", ...(body ?? {}) }),
      );
    },
    mergeFunctions(body) {
      return fetcher<MergeFunctionsResultDto>(
        "/functions/merge",
        jsonRequestInit({ actor: "owner", ...body }),
      );
    },
    draftFunctionWithAi(functionId, body) {
      return fetcher<AiTaskDto>(
        `/functions/${encodeURIComponent(functionId)}/draft-ai`,
        jsonRequestInit({ actor: "owner", ...(body ?? {}) }),
      );
    },
    runAnalysisBatch(body) {
      return fetcher<PullAnalysisBatchResponseDto>(
        "/analysis/batches/run",
        jsonRequestInit({ autoRun: true, ...body }),
      );
    },
  };
}

export const superfishApi: SuperfishApiClient = createSuperfishApi();
