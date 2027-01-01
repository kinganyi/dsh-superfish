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
  superfishCacheEpoch,
  trackSuperfishInflight,
  writeSuperfishCache,
} from "./cache.ts";
import type { ThemePalettePref, ThemeTokens } from "../shared/theme-colors.ts";
import type { ProjectMemberRole } from "../shared/project-role.ts";
export type { ProjectMemberRole } from "../shared/project-role.ts";

export interface ApiEnvelope<T> {
  readonly ok: boolean;
  readonly data: T | null;
  readonly error: { readonly code: string; readonly message: string } | null;
  readonly meta: { readonly ts: string; readonly durationMs: number };
}

export type DbHealthDto = import("../domain/types.ts").DbMigrationHealth;

/** Plugin/build identity delivered by `/health` from `lib/build-stamp.json`. */
export interface PluginBuildDto {
  readonly packageVersion: string;
  readonly gitCommit: string;
  readonly gitDirty: boolean | null;
  readonly buildId: string;
  readonly builtAt: string;
}

export interface HealthDto {
  readonly ok: boolean;
  /** Storage schema edition (e.g. v3.2-unified) — NOT the plugin/runtime version. */
  readonly edition: string;
  /** Optional for compatibility with hosts predating build identity exposure. */
  readonly pluginVersion?: string;
  readonly build?: PluginBuildDto;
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

export type OverviewDto = import("../domain/types.ts").OverviewSummary;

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

export type HonestProgressDto = import("../domain/projects.ts").HonestProgress;

export type ProjectRootDto = import("../domain/projects.ts").ProjectRootView;

export type ProjectKeyResultDto = import("../domain/projects.ts").ProjectKeyResultView;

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

export type ProjectSummaryDto = import("../domain/projects.ts").ProjectSummaryView;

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

export type StreamDto = import("../domain/projects.ts").StreamView;

export type DocRecordDto = import("../domain/projects.ts").DocRecordView;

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

export type ScopeOverlapDto = import("../domain/projects.ts").ScopeOverlapWarning;

export type RoomDto = import("../domain/projects.ts").RoomView;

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
  /**
   * 运行位置按项目成员会话设置：远程驻点 nodeId；缺省/null/空串 = 本机（旧成员默认本机）。
   * 同一 BOT 在不同项目、不同岗位的成员会话可以各不相同。
   */
  readonly runtimeNodeId?: string | null;
  /** 读时 JOIN 的驻点显示名；旧数据缺省时可用驻点列表或 nodeId 兜底。 */
  readonly runtimeNodeName?: string | null;
}

export type GoalProposalStatus = "proposed" | "approved" | "rejected" | "superseded" | "withdrawn";

export type GoalProposalDto = import("../domain/project-governance.ts").GoalProposalView;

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

/** v3.2 remote-station task state carried by an additive `SteeringTargetReceiptDto.remoteState`. */
export type SteeringRemoteTaskState =
  | "queued"
  | "submitted"
  | "accepted"
  | "running"
  | "completed"
  | "replied"
  | "failed";

/** One image attached to a steering-room message (`dataUrl` is a `data:image/...` URL). */
export type RoomMessageAttachmentDto = import("../domain/projects.ts").RoomMessageAttachment;

export type RoomSessionLinkDto = import("../domain/projects.ts").RoomSessionLinkView;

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
  /** Additive (v2.10): resolved "go to conversation" links; absent on older hosts. */
  readonly sessionLinks?: readonly RoomSessionLinkDto[];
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
  /**
   * v3.2 remote-station dispatch: additive receipt fields. Local BOT targets omit them and
   * keep the original five-value `status` semantics untouched.
   */
  readonly taskId?: string;
  readonly nodeId?: string;
  readonly nodeName?: string;
  readonly remoteState?: SteeringRemoteTaskState;
  /**
   * Additive v3.2 remote-station receipt warning: the remote side replied but some artifacts
   * were not returned (e.g. workspace snapshot limit). Absent on normal / local targets and on
   * old receipts; display only.
   */
  readonly artifactsWarning?: string;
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

export type ProjectPatrolReportDto = import("../domain/projects.ts").ProjectPatrolReport;

export interface ProjectDetailDto {
  readonly libraryPending?: number;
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
  /** v3.1 KR governance: definition proposals (newest first). */
  readonly krProposals?: readonly KrProposalDto[];
  /** v3.1 KR governance: all delivery evidence rows of the project (newest first). */
  readonly krDeliveries?: readonly KrDeliveryDto[];
  /** v3.1 KR governance: roots explicitly bound with purpose='artifacts'. */
  readonly artifactRoots?: readonly ProjectRootDto[];
}

export interface BotBriefDto {
  readonly botId: string;
  readonly name: string;
  readonly kind: import("../domain/bots-functions.ts").BotKind;
  readonly isFlagship: boolean;
  readonly status: string;
}

export interface DocContentDto {
  readonly doc: DocRecordDto;
  readonly content: string;
  readonly diff?: ReadonlyArray<{ readonly kind: "same" | "add" | "remove"; readonly text: string }>;
}

export type BotVersionDto = import("../domain/bots-functions.ts").BotVersionView;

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

// ── Remote Stations (设置 → 执行器与外发 → 远程驻点 / 项目管理 → 运行位置) ───

/** Mirrors `RuntimeNodeProbeStatus`; unexpected runtime strings fall back to the "unknown" UI meta. */
export type StationProbeStatusDto =
  | "unknown"
  | "needs_init"
  | "ready"
  | "offline"
  | "incompatible"
  | "error";

/** `GET /stations` item / `StationView`. Fields beyond the core ones are tolerated as optional. */
export interface StationDto {
  readonly nodeId: string;
  readonly name: string;
  readonly transport?: string;
  readonly host: string;
  readonly sshUser: string;
  readonly port?: number;
  readonly workDir: string;
  readonly nodeExe?: string;
  readonly dshEntry?: string;
  readonly dshHome?: string;
  readonly profile?: string;
  readonly enabled?: boolean;
  readonly lastProbeStatus?: StationProbeStatusDto;
  readonly lastProbeDetail?: string;
  readonly lastProbeAt?: string | null;
  readonly lastInitAt?: string | null;
  /** Worker.json summary (object) or its raw JSON text — read defensively, never trusted as HTML. */
  readonly workerState?: unknown;
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly pendingTaskCount?: number;
  readonly runningTaskCount?: number;
  readonly activeTaskCount?: number;
  /** 当前绑定该驻点的活跃项目成员会话数（`GET /stations` 汇总）。 */
  readonly boundMembershipCount?: number;
  readonly lastError?: string | null;
}

/** `POST /stations/:nodeId/probe` response. Offline / needs_init arrive as HTTP 200 data. */
export interface StationProbeResultDto {
  readonly status: StationProbeStatusDto;
  readonly detail?: string;
  readonly probedAt?: string;
  readonly station?: StationDto;
  readonly checks?: unknown;
}

export interface StationInitStepDto {
  readonly name?: string;
  readonly status?: "ok" | "skipped" | "failed" | string;
  readonly detail?: string;
}

/** `POST /stations/:nodeId/initialize` response — `ready:false` must never be shown as a success. */
export interface StationInitializeResultDto {
  readonly station?: StationDto;
  readonly ready?: boolean;
  readonly changed?: boolean;
  readonly steps?: readonly StationInitStepDto[];
  readonly worker?: unknown;
}

export type StationTaskStatusDto =
  | "queued"
  | "submitted"
  | "accepted"
  | "running"
  | "completed"
  | "replied"
  | "failed";

/** `GET /stations/:nodeId/tasks?limit=N` item (debug/receipt view, not a new task model). */
export interface StationTaskDto {
  readonly taskId: string;
  readonly nodeId?: string | null;
  readonly nodeName?: string;
  readonly nodeNameSnapshot?: string;
  readonly botId?: string;
  readonly botName?: string;
  readonly botNameSnapshot?: string;
  readonly status?: StationTaskStatusDto;
  readonly attempts?: number;
  readonly lastError?: string;
  readonly errorCode?: string;
  readonly errorDetail?: string;
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly submittedAt?: string | null;
  readonly acceptedAt?: string | null;
  readonly startedAt?: string | null;
  readonly completedAt?: string | null;
  readonly repliedAt?: string | null;
  readonly ackedAt?: string | null;
  /** Additive: non-blocking artifacts warning surfaced from resultJson for the task row. */
  readonly artifactsWarning?: string;
  readonly resultJson?: Readonly<Record<string, unknown>>;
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

export type FunctionStepDraftDto = import("../domain/bots-functions.ts").FunctionStepDraft;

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
  /** Raw SHA-256 of the real Markdown file on disk (optimistic-lock base for editing). */
  readonly contentSha256?: string;
  readonly observedSha256?: string | null;
  readonly diskChanged?: boolean;
  /** Raw decoded Markdown from disk (BOM stripped, original EOL) for the source editor. */
  readonly sourceContent?: string;
  readonly hasBom?: boolean;
  readonly eol?: "lf" | "crlf";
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

export interface VaultTrashEntryDto {
  readonly trashId: string;
  readonly docId: string;
  readonly rootFingerprint: string;
  readonly originalRelPath: string;
  readonly trashRelPath: string;
  readonly title: string;
  readonly priorAiVisible: boolean;
  readonly originalVersion: number;
  readonly sourceSha256: string;
  readonly sizeBytes: number;
  readonly deletedBy: string;
  readonly deletedAt: string;
  readonly reason: string;
  readonly versionCount: number;
}

export type VaultBrokenLinkDto = import("../domain/vault-push.ts").VaultBrokenLinkView;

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

export type PreflightCheckDto = import("../domain/decision-evolution.ts").PreflightCheckSummary;

export type HumanStoryCardDto = import("../domain/decision-evolution.ts").HumanStoryCard;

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

export type AnalysisOverviewDto = import("../domain/decision-evolution.ts").AnalysisOverviewView;

export type HumanSignalDto = import("../domain/decision-evolution.ts").HumanSignalView;

export type EvolutionMetricsDto = import("../domain/decision-evolution.ts").EvolutionMetrics;

export type EvolutionInboxDto = import("../domain/decision-evolution.ts").EvolutionInboxView;

export type EvolutionSignalsPageDto = import("../domain/decision-evolution.ts").EvolutionSignalsPageView;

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

export type AiBudgetDto = import("../domain/executors-policy.ts").AiBudgetView;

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

export type CorpusTieringConfigDto = import("../domain/corpus-v3.ts").CorpusTieringConfig;

export type CorpusVolumeDto = import("../domain/corpus-v3.ts").CorpusVolumeView;

export type BackfillProgressDto = import("../domain/corpus-v3.ts").BackfillProgressView;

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

export type CorpusStorageOverviewDto = import("../domain/corpus-v3.ts").CorpusStorageOverview;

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

export type RelocationJobDto = import("../domain/storage-location.ts").RelocationJobView;

export interface StorageLocationsOverviewDto {
  readonly locations: StorageLocationsConfigDto;
  readonly activeJob: RelocationJobDto | null;
  readonly history: readonly RelocationJobDto[];
}

export type RelocationPreflightResultDto = import("../domain/storage-location.ts").RelocationPreflightResult;

export interface StartStorageRelocationResultDto {
  readonly jobId: string;
  readonly job: RelocationJobDto;
}

export type DiskReconcileIssueCodeDto =
  | "vault_file_missing"
  | "vault_path_invalid"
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

export type StorageReconcileReportDto = import("../domain/storage-location.ts").StorageReconcileReport;

export type VaultMissingDocDto = import("../domain/storage-location.ts").VaultMissingDocView;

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

export type AnalysisAutoRunGroupKindDto =
  | "vault_analysis"
  | "corpus_triage"
  | "memory_consolidate";

export type AnalysisAutoRunStatusDto =
  | "idle"
  | "running"
  | "stopping"
  | "done"
  | "failed"
  | "stopped";

export interface AnalysisAutoRunStateDto {
  readonly groupKind: AnalysisAutoRunGroupKindDto;
  readonly status: AnalysisAutoRunStatusDto;
  readonly currentBatchId: string | null;
  readonly batchesStarted: number;
  readonly itemsProcessed: number;
  readonly lastError: string | null;
  readonly startedAt: string | null;
  readonly updatedAt: string;
  readonly endedAt: string | null;
  readonly order: "newest" | "oldest";
  readonly includeSubagents: boolean;
  readonly stopReason?: "max_batches" | "no_progress" | "time_limit" | null;
}

export interface AnalysisAutoRunListDto {
  readonly runs: readonly AnalysisAutoRunStateDto[];
}

export interface AnalysisAutoRunStartRequestDto {
  readonly groupKind: AnalysisAutoRunGroupKindDto;
  readonly order?: "newest" | "oldest";
  readonly includeSubagents?: boolean;
}

export interface AnalysisAutoRunStopRequestDto {
  readonly groupKind: AnalysisAutoRunGroupKindDto;
}

export interface ThemeColorsEffectiveDto {
  readonly light: ThemeTokens;
  readonly dark: ThemeTokens;
}

export interface ThemeColorsSummaryDto {
  readonly pref: ThemePalettePref;
  readonly effective: ThemeColorsEffectiveDto;
  readonly source: "saved" | "default" | "unavailable";
}

export interface ThemeColorsResponseDto {
  readonly saved?: boolean;
  readonly source?: "saved" | "default";
  readonly pref: ThemePalettePref;
  readonly effective: ThemeColorsEffectiveDto;
  readonly updatedAt?: string | null;
}

export interface SettingsOverviewDto {
  readonly prefs: {
    readonly quietMode: boolean;
    readonly autoAnswerQuestions: boolean;
    readonly themeMode: "auto" | "light" | "dark";
    readonly themeColors?: ThemeColorsSummaryDto;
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

export type AttentionItemDto = import("../domain/storage-port.ts").AttentionItemView;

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

export type BrainGraphNodeDto = import("../domain/cognitive-graph.ts").BrainGraphNode;

export type BrainGraphEdgeDto = import("../domain/cognitive-graph.ts").BrainGraphEdge;

export type BrainGraphSideDto = import("../domain/cognitive-graph.ts").BrainGraphSide;

export type DualBrainGraphDto = import("../domain/cognitive-graph.ts").DualBrainGraphView;

export type VaultTagStatDto = import("../domain/cognitive-graph.ts").VaultTagStatView;

export type VaultTagBackfillDto = import("../domain/cognitive-graph.ts").VaultTagBackfillResult;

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

/** Request options for the shared low-level JSON transport (`requestSuperfishJson`). */
export interface SuperfishJsonRequestInit extends RequestInit {
  /** URL base prepended to the request path; defaults to `/superfish/api`. */
  readonly baseUrl?: string;
  /** Injectable fetch implementation; defaults to the global `fetch` at call time. */
  readonly fetchImpl?: typeof fetch;
  /** `null` disables the client-side timeout; omitted uses the shared timeout policy. */
  readonly timeoutMs?: number | null;
  /** Add the default `accept: application/json` header (default true). */
  readonly acceptJson?: boolean;
}

/**
 * Structured outcome of the low-level JSON transport. Transport/protocol failures are returned
 * (never thrown) so higher layers can keep their own public error shapes and messages.
 */
export type SuperfishJsonResult<T> =
  | {
      readonly ok: true;
      readonly status: number;
      readonly data: T;
      readonly durationMs: number;
      readonly ts: string;
    }
  | {
      readonly ok: false;
      readonly kind: "timeout";
      readonly code: "TIMEOUT";
      readonly message: string;
      readonly cause?: unknown;
    }
  | {
      readonly ok: false;
      readonly kind: "aborted";
      readonly code: "ABORTED";
      readonly message: string;
      readonly cause?: unknown;
    }
  | {
      readonly ok: false;
      readonly kind: "network";
      readonly code: "NETWORK_UNREACHABLE";
      readonly message: string;
      readonly cause?: unknown;
    }
  | {
      readonly ok: false;
      readonly kind: "invalid_json";
      readonly code: string;
      readonly message: string;
      readonly status: number;
      readonly cause?: unknown;
    }
  | {
      readonly ok: false;
      readonly kind: "envelope";
      readonly code: string;
      readonly message: string;
      readonly status: number;
      /** Normalized envelope error code/message for adapters with their own wording. */
      readonly envelopeCode?: string;
      readonly envelopeMessage?: string;
      /** True when the body was an `ok: true` envelope whose `data` field is absent. */
      readonly missingData: boolean;
      readonly detailData?: unknown;
    };

function isJsonRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizeRequestHeaders(input: HeadersInit | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!input) return out;
  if (typeof Headers !== "undefined" && input instanceof Headers) {
    input.forEach((value, key) => {
      out[key] = value;
    });
    return out;
  }
  if (Array.isArray(input)) {
    for (const pair of input) {
      if (typeof pair[0] === "string" && typeof pair[1] === "string") out[pair[0]] = pair[1];
    }
    return out;
  }
  for (const [key, value] of Object.entries(input)) {
    if (typeof value === "string") out[key] = value;
  }
  return out;
}

function transportFailure(
  controller: AbortController | null,
  timedOut: boolean,
  cause: unknown,
): SuperfishJsonResult<never> {
  if (timedOut) {
    return { ok: false, kind: "timeout", code: "TIMEOUT", message: "请求超时，请稍后重试", cause };
  }
  if (controller?.signal.aborted) {
    return { ok: false, kind: "aborted", code: "ABORTED", message: "请求已取消", cause };
  }
  return {
    ok: false,
    kind: "network",
    code: "NETWORK_UNREACHABLE",
    message: "无法连接本地服务，请确认 DSH 正在运行",
    cause,
  };
}

/**
 * Low-level unified JSON transport shared by every `/superfish/api` client:
 * URL build, a single `fetch`, the shared timeout policy, external abort, safe JSON/envelope
 * parsing and normalized failure results. It deliberately knows nothing about SWR caching,
 * single-flight, tag caches or automatic retries — those stay with each caller.
 */
export async function requestSuperfishJson<T>(
  path: string,
  init: SuperfishJsonRequestInit = {},
): Promise<SuperfishJsonResult<T>> {
  const {
    baseUrl = "/superfish/api",
    fetchImpl,
    timeoutMs: explicitTimeoutMs,
    acceptJson = true,
    ...requestInit
  } = init;
  const externalSignal = requestInit.signal ?? null;
  const base = baseUrl.replace(/\/+$/, "");
  const isAbsoluteUrl = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(path) || path.startsWith("//");
  const normalizedPath = isAbsoluteUrl ? path : path.startsWith("/") ? path : `/${path}`;
  const url = isAbsoluteUrl ? normalizedPath : `${base}${normalizedPath}`;
  const timeoutMs = explicitTimeoutMs === null
    ? null
    : typeof explicitTimeoutMs === "number" && Number.isFinite(explicitTimeoutMs) && explicitTimeoutMs > 0
      ? Math.trunc(explicitTimeoutMs)
      : resolveSuperfishTimeoutMs(normalizedPath, undefined);

  const controller = typeof AbortController === "function" ? new AbortController() : null;
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (controller && timeoutMs !== null) {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
  }
  const onExternalAbort = (): void => {
    controller?.abort();
  };
  if (externalSignal && controller) {
    if (externalSignal.aborted) controller.abort();
    else externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }

  try {
    const callerHeaders = normalizeRequestHeaders(requestInit.headers);
    const headers: Record<string, string> = acceptJson
      ? { accept: "application/json", ...callerHeaders }
      : callerHeaders;
    const fetchInit: RequestInit = {
      ...requestInit,
      cache: "no-store",
      headers,
      signal: controller ? controller.signal : externalSignal,
    };
    const doFetch: typeof fetch = fetchImpl ?? fetch;
    let response: Response;
    try {
      response = await doFetch(url, fetchInit);
    } catch (cause) {
      return transportFailure(controller, timedOut, cause);
    }
    let parsed: unknown;
    const invalidJson = (cause: unknown): SuperfishJsonResult<T> => ({
      ok: false,
      kind: "invalid_json",
      code: `HTTP_${response.status}`,
      message: `服务返回格式异常（HTTP ${response.status}）`,
      status: response.status,
      ...(cause !== undefined ? { cause } : {}),
    });
    if (typeof response.text === "function") {
      let text: string;
      try {
        text = await response.text();
      } catch (cause) {
        return transportFailure(controller, timedOut, cause);
      }
      try {
        parsed = JSON.parse(text);
      } catch (cause) {
        return invalidJson(cause);
      }
    } else if (typeof (response as { json?: unknown }).json === "function") {
      // Legacy Response-like test doubles only implement `json()`; keep parsing them safely.
      try {
        parsed = await (response as { json: () => Promise<unknown> }).json();
      } catch (cause) {
        if (timedOut || controller?.signal.aborted) return transportFailure(controller, timedOut, cause);
        return invalidJson(cause);
      }
    } else {
      return invalidJson(undefined);
    }
    const record = isJsonRecord(parsed) ? parsed : null;
    const envelopeOk = record?.ok === true;
    const data = record ? record.data : undefined;
    if (response.ok && envelopeOk && data !== undefined) {
      const meta = record && isJsonRecord(record.meta) ? record.meta : null;
      const durationMs = meta && typeof meta.durationMs === "number" && Number.isFinite(meta.durationMs)
        ? meta.durationMs
        : 0;
      const ts = meta && typeof meta.ts === "string" ? meta.ts : "";
      return { ok: true, status: response.status, data: data as T, durationMs, ts };
    }
    const errorRecord = record && isJsonRecord(record.error) ? record.error : null;
    const rawCode = errorRecord?.code;
    const rawMessage = errorRecord?.message;
    const envelopeCode = typeof rawCode === "string" && rawCode.trim() ? rawCode : undefined;
    const envelopeMessage = typeof rawMessage === "string" ? rawMessage : undefined;
    return {
      ok: false,
      kind: "envelope",
      code: envelopeCode ?? `HTTP_${response.status}`,
      message: envelopeMessage ?? `请求失败（HTTP ${response.status}）`,
      status: response.status,
      ...(envelopeCode !== undefined ? { envelopeCode } : {}),
      ...(envelopeMessage !== undefined ? { envelopeMessage } : {}),
      missingData: envelopeOk && record !== null && !("data" in record),
      ...(record && record.data !== null && record.data !== undefined ? { detailData: record.data } : {}),
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (externalSignal && controller) externalSignal.removeEventListener("abort", onExternalAbort);
  }
}

function fetchResultFromTransport<T>(result: SuperfishJsonResult<T>): FetchResult<T> {
  if (result.ok) {
    return { ok: true, data: result.data, durationMs: result.durationMs, ts: result.ts };
  }
  if (result.kind === "timeout") return { ok: false, code: "TIMEOUT", message: "请求超时，请稍后重试" };
  if (result.kind === "aborted") return { ok: false, code: "ABORTED", message: "请求已取消" };
  if (result.kind === "network") {
    return { ok: false, code: "NETWORK_UNREACHABLE", message: "无法连接本地服务，请确认 DSH 正在运行" };
  }
  if (result.kind === "invalid_json") return { ok: false, code: result.code, message: result.message };
  return {
    ok: false,
    code: result.code,
    message: result.message,
    ...(result.detailData !== undefined ? { detailData: result.detailData } : {}),
  };
}

export async function fetchSuperfish<T>(
  path: string,
  init?: FetchSuperfishInit,
): Promise<FetchResult<T>> {
  const { timeoutMs: explicitTimeoutMs, ...requestInit } = init ?? {};
  const method = (requestInit.method ?? "GET").toUpperCase();
  // Private conversations and archive downloads never enter the shared renderer SWR cache.
  if (/^\/(?:companion|library)(?:[/?]|$)/.test(path)) {
    return executeSuperfishRequest<T>(path, requestInit, explicitTimeoutMs);
  }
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
    // Capture the cache generation before awaiting. A successful write bumps
    // the epoch while this read is in flight; its (now stale) response must
    // not be cached as if it were read after the write.
    const epoch = superfishCacheEpoch();
    const result = await executeSuperfishRequest<T>(path, requestInit, explicitTimeoutMs);
    if (result.ok) {
      if (isReadRequest) {
        if (superfishCacheEpoch() === epoch) {
          writeSuperfishCache<T>(path, {
            data: result.data,
            ts: result.ts,
            fetchedAt: Date.now(),
            durationMs: result.durationMs,
          });
        }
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

/**
 * `FetchResult` adapter over `requestSuperfishJson` (the pre-existing public request core).
 * Keeps the exact `FetchResult` shape and `TIMEOUT`/`ABORTED`/`NETWORK_UNREACHABLE` codes.
 */
export async function executeSuperfishRequest<T>(
  path: string,
  requestInit: RequestInit = {},
  explicitTimeoutMs?: number,
): Promise<FetchResult<T>> {
  const result = await requestSuperfishJson<T>(path, {
    ...requestInit,
    ...(explicitTimeoutMs !== undefined ? { timeoutMs: explicitTimeoutMs } : {}),
  });
  return fetchResultFromTransport(result);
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
  startAnalysisAutoRun(
    body: AnalysisAutoRunStartRequestDto,
  ): Promise<FetchResult<AnalysisAutoRunStateDto>>;
  stopAnalysisAutoRun(
    body: AnalysisAutoRunStopRequestDto,
  ): Promise<FetchResult<AnalysisAutoRunStateDto>>;
  runBackup(options?: {
    readonly includeCorpus?: boolean;
    readonly actor?: string;
  }): Promise<FetchResult<BackupManifestDto>>;
  getDualBrainGraph(params?: {
    readonly humanDepth?: BrainGraphDepth;
    readonly aiDepth?: BrainGraphDepth;
    readonly humanFocusId?: string | null;
    readonly aiFocusId?: string | null;
    readonly maxNodesPerSide?: number;
  }): Promise<FetchResult<DualBrainGraphDto>>;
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
    startAnalysisAutoRun(body) {
      return fetcher<AnalysisAutoRunStateDto>(
        "/analysis/auto-run",
        jsonRequestInit({ ...body, action: "start" }),
      );
    },
    stopAnalysisAutoRun(body) {
      return fetcher<AnalysisAutoRunStateDto>(
        "/analysis/auto-run",
        jsonRequestInit({ ...body, action: "stop" }),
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

// ─────────────────────────────────────────────────────────────────────────────
// v3.1 Key Result (KR) governance — Owner-only writes.
// Types mirror `src/domain/kr-governance.ts` / `src/domain/patrol-followups.ts`.
// Every mutation returns the existing `FetchResult` envelope so backend error
// codes/messages (400/403/409/422 …) pass through unchanged.
// ─────────────────────────────────────────────────────────────────────────────

export type KrLifecycleDto = import("../domain/kr-governance.ts").KrLifecycle;
export type KrProposalDto = import("../domain/kr-governance.ts").KrProposalView;
export type KrProposalStatusDto = import("../domain/kr-governance.ts").KrProposalStatus;
export type KrDeliveryDto = import("../domain/kr-governance.ts").KrDeliveryView;
export type KrDeliveryKindDto = import("../domain/kr-governance.ts").KrDeliveryKind;
export type KrDeliverableSpecDto = import("../domain/kr-governance.ts").KrDeliverableSpec;
export type KrNudgeResultDto = import("../domain/patrol-followups.ts").KeyResultNudgeResult;

/** Fields an Owner may set on a KR definition (no status/progressPct/achieved — frozen read-only). */
export interface KrDefinitionEditsDto {
  readonly title?: string;
  readonly deliverable?: string;
  readonly visibleOutcome?: string;
  readonly acceptance?: string;
  readonly requiredKinds?: readonly KrDeliveryKindDto[];
  readonly deliverableSpec?: KrDeliverableSpecDto;
  readonly streamId?: string | null;
  readonly ownerBotId?: string | null;
  readonly dueAt?: string | null;
}

export interface KrDefinitionInputDto {
  readonly title: string;
  readonly deliverable: string;
  readonly visibleOutcome: string;
  readonly acceptance: string;
  readonly requiredKinds: readonly KrDeliveryKindDto[];
  readonly streamId?: string | null;
  readonly ownerBotId?: string | null;
  readonly dueAt?: string | null;
}

export interface KrProposalCreateDto extends KrDefinitionInputDto {
  readonly krId?: string | null;
  readonly baseVersion?: number;
  readonly rationale?: string;
  readonly openQuestions?: readonly string[];
  readonly sourceMessageId?: string | null;
}

export interface KrDeliverySubmitDto {
  readonly kind: KrDeliveryKindDto;
  readonly target: string;
  readonly note?: string;
  readonly supersedesDeliveryId?: string | null;
}

export interface KrProposalApprovalResultDto {
  readonly proposal: KrProposalDto;
  readonly keyResult: ProjectKeyResultDto;
}

export interface KrDeliveryMutationResultDto {
  readonly delivery: KrDeliveryDto;
  readonly keyResult: ProjectKeyResultDto;
}

function krPath(projectKey: string, suffix: string): string {
  return `/projects/${encodeURIComponent(projectKey)}${suffix}`;
}

/** POST /projects/:key/key-result-proposals/:proposalId/approve — Owner approves, optionally with edits. */
export function approveKrProposal(
  projectKey: string,
  proposalId: string,
  body?: { readonly edits?: KrDefinitionEditsDto; readonly note?: string },
): Promise<FetchResult<KrProposalApprovalResultDto>> {
  return fetchSuperfish(
    krPath(projectKey, `/key-result-proposals/${encodeURIComponent(proposalId)}/approve`),
    jsonRequestInit(body ?? {}),
  );
}

/** POST /projects/:key/key-result-proposals/:proposalId/reject — Owner rejects with optional note. */
export function rejectKrProposal(
  projectKey: string,
  proposalId: string,
  body?: { readonly note?: string },
): Promise<FetchResult<KrProposalDto>> {
  return fetchSuperfish(
    krPath(projectKey, `/key-result-proposals/${encodeURIComponent(proposalId)}/reject`),
    jsonRequestInit(body ?? {}),
  );
}

/**
 * PATCH /projects/:key/key-results/:krId — Owner edits a KR definition with optimistic `baseVersion`.
 * A stale version returns code `KR_VERSION_CONFLICT` (HTTP 409).
 */
export function updateKrDefinition(
  projectKey: string,
  krId: string,
  body: { readonly baseVersion: number; readonly edits: KrDefinitionEditsDto },
): Promise<FetchResult<ProjectKeyResultDto>> {
  return fetchSuperfish(
    krPath(projectKey, `/key-results/${encodeURIComponent(krId)}`),
    jsonRequestInit(body, "PATCH"),
  );
}

/** POST /projects/:key/key-results/:krId/adopt-legacy — Owner reviews + adopts one legacy KR → active. */
export function adoptLegacyKr(
  projectKey: string,
  krId: string,
  body: KrDefinitionInputDto & { readonly note?: string },
): Promise<FetchResult<KrProposalApprovalResultDto>> {
  return fetchSuperfish(
    krPath(projectKey, `/key-results/${encodeURIComponent(krId)}/adopt-legacy`),
    jsonRequestInit(body),
  );
}

/** POST /projects/:key/key-results/:krId/retire — soft retire (history/evidence retained). */
export function retireKr(
  projectKey: string,
  krId: string,
  body?: { readonly note?: string },
): Promise<FetchResult<ProjectKeyResultDto>> {
  return fetchSuperfish(
    krPath(projectKey, `/key-results/${encodeURIComponent(krId)}/retire`),
    jsonRequestInit(body ?? {}),
  );
}

/** POST /projects/:key/key-results/:krId/reopen — Owner reopens an achieved/rework/retired KR → active. */
export function reopenKr(
  projectKey: string,
  krId: string,
  body?: { readonly note?: string },
): Promise<FetchResult<ProjectKeyResultDto>> {
  return fetchSuperfish(
    krPath(projectKey, `/key-results/${encodeURIComponent(krId)}/reopen`),
    jsonRequestInit(body ?? {}),
  );
}

/** POST …/deliveries/:deliveryId/accept — Owner acceptance (the ONLY path to `achieved`). */
export function acceptKrDelivery(
  projectKey: string,
  krId: string,
  deliveryId: string,
  body?: { readonly note?: string },
): Promise<FetchResult<KrDeliveryMutationResultDto & { readonly achieved: boolean; readonly missingKinds: readonly KrDeliveryKindDto[] }>> {
  return fetchSuperfish(
    krPath(projectKey, `/key-results/${encodeURIComponent(krId)}/deliveries/${encodeURIComponent(deliveryId)}/accept`),
    jsonRequestInit(body ?? {}),
  );
}

/** POST …/deliveries/:deliveryId/reject — Owner rejects evidence → KR enters `rework`. */
export function rejectKrDelivery(
  projectKey: string,
  krId: string,
  deliveryId: string,
  body?: { readonly note?: string },
): Promise<FetchResult<KrDeliveryMutationResultDto>> {
  return fetchSuperfish(
    krPath(projectKey, `/key-results/${encodeURIComponent(krId)}/deliveries/${encodeURIComponent(deliveryId)}/reject`),
    jsonRequestInit(body ?? {}),
  );
}

/** POST /projects/:key/roots purpose=artifacts — Owner binds an artifacts evidence root (real directory). */
export function addArtifactRoot(
  projectKey: string,
  body: { readonly path: string; readonly label?: string; readonly streamId?: string | null },
): Promise<FetchResult<ProjectSummaryDto>> {
  return fetchSuperfish(
    krPath(projectKey, "/roots"),
    jsonRequestInit({
      path: body.path,
      label: body.label,
      ...(body.streamId ? { streamId: body.streamId } : {}),
      purpose: "artifacts",
    }),
  );
}

/** DELETE /projects/:key/roots/:rootId — Owner unbinds a project root. */
export function removeProjectRoot(
  projectKey: string,
  rootId: string,
): Promise<FetchResult<ProjectSummaryDto>> {
  return fetchSuperfish(krPath(projectKey, `/roots/${encodeURIComponent(rootId)}`), { method: "DELETE" });
}

// ─────────────────────────────────────────────────────────────────────────────
// v3.1 Patrol reminders & persistent follow-ups — Owner-only writes.
// Types mirror `src/domain/patrol-followups.ts`; views are returned unchanged
// inside the existing `FetchResult` envelope, so backend error codes
// (REMINDER_STALE / NO_ASSIGNEE / URGE_COOLDOWN / URGE_LIMIT / OWNER_REQUIRED …)
// pass through to the panel without translation.
// ─────────────────────────────────────────────────────────────────────────────

export type PatrolFollowupStatusDto = import("../domain/patrol-followups.ts").PatrolFollowupStatus;
export type PatrolReminderKindDto = import("../domain/patrol-followups.ts").PatrolReminderKind;
export type PatrolAssigneeRoleDto = import("../domain/patrol-followups.ts").PatrolAssigneeRole;
export type PatrolCloseReasonDto = import("../domain/patrol-followups.ts").PatrolCloseReason;
export type PatrolAssigneeDto = import("../domain/patrol-followups.ts").PatrolAssignee;
export type PatrolReminderDto = import("../domain/patrol-followups.ts").PatrolReminder;
export type PatrolGoalRefDto = import("../domain/patrol-followups.ts").PatrolGoalRef;
export type PatrolUrgeDto = import("../domain/patrol-followups.ts").PatrolUrgeView;
export type PatrolFollowupDto = import("../domain/patrol-followups.ts").PatrolFollowupView;
export type PatrolFollowupsViewDto = import("../domain/patrol-followups.ts").PatrolFollowupsView;
export type PatrolFollowupCreateResultDto = import("../domain/patrol-followups.ts").PatrolFollowupCreateResult;
export type PatrolFollowupUrgeResultDto = import("../domain/patrol-followups.ts").PatrolFollowupCreateResult;
export type PatrolFollowupBatchItemDto = import("../domain/patrol-followups.ts").PatrolFollowupBatchItem;
export type PatrolFollowupBatchResultDto = import("../domain/patrol-followups.ts").PatrolFollowupBatchResult;

/** Body for POST /projects/:key/patrol-followups/batch (all:true or a non-empty reminderKeys list). */
export interface PatrolFollowupBatchRequestDto {
  readonly reminderKeys?: readonly string[];
  readonly all?: boolean;
}

/** Body for POST /projects/:key/patrol-followups/:id/close. */
export interface PatrolFollowupCloseInputDto {
  readonly reason: PatrolCloseReasonDto;
  readonly note?: string;
}

/** Close response: `data.followup` is canonical (follow-up fields are also spread at `data`). */
export interface PatrolFollowupCloseResultDto {
  readonly followup: PatrolFollowupDto;
}

/** GET /projects/:key/patrol-followups?status=active|all — derived reminders + persisted follow-ups. */
export function listPatrolFollowups(
  projectKey: string,
  status?: "active" | "all",
): Promise<FetchResult<PatrolFollowupsViewDto>> {
  const qs = status ? `?status=${encodeURIComponent(status)}` : "";
  return fetchSuperfish<PatrolFollowupsViewDto>(krPath(projectKey, `/patrol-followups${qs}`));
}

/** POST /projects/:key/patrol-followups {reminderKey} — one follow-up (HTTP 200 = deduped existing active row). */
export function createPatrolFollowup(
  projectKey: string,
  reminderKey: string,
): Promise<FetchResult<PatrolFollowupCreateResultDto>> {
  return fetchSuperfish<PatrolFollowupCreateResultDto>(
    krPath(projectKey, "/patrol-followups"),
    jsonRequestInit({ reminderKey }),
  );
}

/** POST /projects/:key/patrol-followups/batch {reminderKeys?, all?} — per-item results; failures are listed in `items`. */
export function createPatrolFollowupsBatch(
  projectKey: string,
  body: PatrolFollowupBatchRequestDto,
): Promise<FetchResult<PatrolFollowupBatchResultDto>> {
  return fetchSuperfish<PatrolFollowupBatchResultDto>(
    krPath(projectKey, "/patrol-followups/batch"),
    jsonRequestInit(body),
  );
}

/** POST /projects/:key/patrol-followups/:id/urge {} — Owner re-urge; 429/409 codes/messages pass through. */
export function urgePatrolFollowup(
  projectKey: string,
  followupId: string,
): Promise<FetchResult<PatrolFollowupUrgeResultDto>> {
  return fetchSuperfish<PatrolFollowupUrgeResultDto>(
    krPath(projectKey, `/patrol-followups/${encodeURIComponent(followupId)}/urge`),
    jsonRequestInit({}),
  );
}

/** POST /projects/:key/patrol-followups/:id/close {reason, note?} — Owner closes; `data.followup` is canonical. */
export function closePatrolFollowup(
  projectKey: string,
  followupId: string,
  body: PatrolFollowupCloseInputDto,
): Promise<FetchResult<PatrolFollowupCloseResultDto>> {
  return fetchSuperfish<PatrolFollowupCloseResultDto>(
    krPath(projectKey, `/patrol-followups/${encodeURIComponent(followupId)}/close`),
    jsonRequestInit(body),
  );
}
