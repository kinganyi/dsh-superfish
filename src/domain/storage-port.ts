/**
 * StoragePort: pure domain-facing storage contract implemented by Layer 1 (`src/storage/`).
 * Keeps `src/domain/` 100% free of `node:sqlite`, `node:fs`, and `@deepseek-ai/*`.
 */
import type { StoredEventRow } from "./events-hashchain.ts";
import type {
  BotBriefView,
  BotDetailView,
  BotKind,
  BotWriterView,
  CreateFunctionRevisionDraftInput,
  FunctionBriefView,
  FunctionCaseKind,
  FunctionCaseSource,
  FunctionCaseView,
  FunctionDetailView,
  FunctionLevel,
  FunctionPackage,
  FunctionRevisionView,
  FunctionStatus,
  FunctionStepDraft,
  MergeFunctionsInput,
  MergeFunctionsResult,
  UpdateFunctionRevisionDraftPatch,
} from "./bots-functions.ts";
import type {
  BuildMemoryLinksBatchInput,
  BuildMemoryLinksBatchResult,
  DualBrainGraphParams,
  DualBrainGraphView,
  LinkMemoriesInput,
  LinkMemoriesResult,
  VaultTagBackfillResult,
  VaultTagStatView,
} from "./cognitive-graph.ts";
import type {
  DeleteProjectImpact,
  DeleteProjectResult,
  DocRecordView,
  PresenceView,
  ProjectDetailView,
  ProjectKeyResultView,
  ProjectPatrolReport,
  ProjectRootView,
  ProjectSummaryView,
  QuestionAnswerItem,
  QuestionItemSpec,
  QuestionTicketStatus,
  QuestionTicketView,
  RoomMessageAttachment,
  RoomMessageDeliveryStatus,
  RoomMessageView,
  RoomView,
  SessionView,
  StreamView,
  TimelineLinkView,
  UpdateProjectInput,
} from "./projects.ts";
import type {
  GoalProposalStatus,
  GoalProposalView,
  ProjectMemberRole,
  ProjectMembershipView,
  RoomSteeringHopStats,
} from "./project-governance.ts";
import type {
  KrAcceptDeliveryStoreResult,
  KrAdoptLegacyStoreInput,
  KrCreateStoreInput,
  KrDeliverySubmitStoreInput,
  KrDeliveryView,
  KrNudgeCandidateView,
  KrProposalCreateInput,
  KrProposalEdits,
  KrProposalStatus,
  KrProposalView,
  KrSettleProposalStoreResult,
  KrUpdateDefinitionStoreInput,
} from "./kr-governance.ts";
import type {
  PatrolCloseReason,
  PatrolFollowupInsertInput,
  PatrolFollowupStatus,
  PatrolFollowupView,
  PatrolUrgeView,
} from "./patrol-followups.ts";
import type { ObservedSummary, UtilityScore } from "./function-scorecard.ts";
import type {
  NormalizedRuntimeNodeProbe,
  RuntimeNodeTransport,
  RuntimeNodeView,
  StationTaskArtifact,
  StationTaskRowInsert,
  StationTaskStatePatch,
  StationTaskView,
} from "./runtime-stations.ts";

export interface AnalysisBatchReport extends AnalysisBatchItems {
  readonly batchId: string;
  readonly actorId: string;
}

export interface AnalysisProgressWrite extends AnalysisBatchProgressPatch {
  readonly managedBy?: "analysis_runner" | "external_bot";
  readonly distilledSegmentIds?: readonly number[];
  /** O-05: memory-consolidate entries fully persisted in this chunk (`mem:<entryId>[:hash]`). */
  readonly completedEntryIds?: readonly string[];
}

export type FunctionOutcomeSource = "tool" | "api" | "manual" | "trial" | "legacy";

/**
 * Server-internal seed for the owner-confirmed native preset replacement
 * (`SuperfishEngine.replaceNativePreset`). Never parsed from an HTTP request body: only the engine's
 * replacement transaction builds these from `FLAGSHIP_PM_FUNCTION_PACKAGE` / `FACTORY_ROLE_FUNCTIONS`.
 *
 * `status` is the target lifecycle: `published` seeds go live through the trusted replacement
 * publish path (cold-start tolerance for prediction/samples, structure/size still block); `review`
 * and `draft` seeds stay unpublished and are never auto-published.
 */
export interface NativePresetFunctionSeed {
  readonly slug: string;
  readonly name: string;
  readonly summary: string;
  readonly level: FunctionLevel;
  readonly status: "published" | "review" | "draft";
  readonly covers: readonly string[];
  readonly doesNotCover: readonly string[];
  readonly body: string;
  readonly steps: readonly FunctionStepDraft[];
  /** Owner BOT used only when the function is created by this replacement; existing rows keep theirs. */
  readonly ownerBotId?: string | null;
}

export interface NativePresetFunctionResult {
  readonly detail: FunctionDetailView;
  readonly action: "created" | "replaced" | "unchanged";
  readonly revisionId: string | null;
}

/** P2-3: one persona file written while a native preset replacement transaction runs. */
export interface PersonaWriteRecord {
  /** Repo/data-dir relative path, e.g. `docs/bots/<botId>/prompt.v2.md`. */
  readonly relPath: string;
  readonly botId: string;
  /** False when the exact path already existed before this write (never cleaned on rollback). */
  readonly created: boolean;
}

export interface PersonaWriteCleanupResult {
  readonly removed: readonly string[];
  readonly failed: readonly string[];
}

export interface FunctionOutcomeRecordOptions {
  readonly revisionId?: string;
  readonly executionId?: string;
  readonly source?: FunctionOutcomeSource;
  readonly actorKind?: string;
}

export interface FunctionOutcomeRecordResult {
  readonly detail: FunctionDetailView;
  readonly circuitBroken: boolean;
  readonly revisionId: string | null;
  readonly trial: boolean;
  readonly deduplicated: boolean;
  readonly observed: ObservedSummary | null;
  readonly utility: UtilityScore | null;
}

export type { DeleteProjectImpact, DeleteProjectResult, UpdateProjectInput };
import type {
  AiBudgetView,
  AuditRowView,
  BackupCorpusVolumeSummary,
  BackupManifestView,
  DeciderDeleteResult,
  DeciderView,
  DestructiveIntentView,
  ExecutorCapabilityTier,
  ExecutorCwdPolicy,
  ExecutorKind,
  ExecutorProbeStatus,
  ExecutorView,
  PolicyView,
  RunOnlineBackupOptions,
  TieredBackupManifestView,
} from "./executors-policy.ts";
import type {
  AdmissionDecisionState,
  AiTaskRowView,
  AnalysisBatchItems,
  AnalysisBatchProgressPatch,
  AnalysisBatchView,
  AnalysisGroupKind,
  AnalysisOverviewView,
  AiDelegationView,
  DecisionProposalView,
  EvolutionInboxView,
  EvolutionSignalsPageView,
  MarkSessionAnalystResult,
  PendingApprovalCardView,
  VaultCategoryVocabularyItem,
} from "./decision-evolution.ts";
import type {
  FederatedSearchHit,
  FederatedSearchResponse,
  ProvenanceGraph,
  ProvenanceNodeKind,
} from "./search-provenance.ts";
import type {
  InjectContextBundle,
  MemoryEntryView,
  PushCandidate,
  VaultBrokenLinkView,
  VaultDocCreateResult,
  VaultDocDetailView,
  VaultDocEditResult,
  VaultDocSummaryView,
  VaultImportBatchView,
  VaultTrashEntryView,
  VaultTrashPurgeResult,
  VaultTrashRestoreResult,
  VaultTrashResult,
} from "./vault-push.ts";
import type { InjectContextMode, MemoryDecayClass, MemoryScopeKind } from "./memory-scope.ts";
import type { TimelineMeasure } from "./timeline.ts";
import type { DbMigrationHealth, OverviewSummary } from "./types.ts";
import type {
  CorpusAccessAction,
  CorpusAccessLogView,
  CorpusAdapterStateRow,
  CorpusCascadeHit,
  CorpusCascadeSearchParams,
  CorpusCascadeSearchResult,
  CorpusChannelKind,
  CorpusFtsIntegrityResult,
  CorpusIngestMode,
  CorpusIngestTokenChannelKind,
  CorpusIngestTokenView,
  CorpusPrivacyTier,
  CorpusRecordKind,
  CorpusRole,
  CorpusSegmentDetail,
  CorpusSegmentWithContext,
  CorpusSourceWatermarkView,
  CorpusStorageStats,
  CorpusTieringConfig,
  CorpusVolumeView,
  CreatedCorpusIngestToken,
} from "./corpus-v3.ts";
import type {
  ManagedStorageKind,
  RelocationJobView,
  RelocationPreflightResult,
  StorageLocationsConfig,
  StorageReconcileReport,
  VaultMissingDocView,
} from "./storage-location.ts";

/**
 * Monotonic write generations of the three physical databases (v2.6 engine read cache).
 * `controlGen` / `memoryGen` are bumped by the storage-layer mutation-tracking proxy on every
 * successful mutating statement; `corpusGen` combines the explicit cross-thread write push with a
 * `PRAGMA data_version` fallback probe.
 */
export interface StorageGenerations {
  readonly controlGen: number;
  readonly memoryGen: number;
  readonly corpusGen: number;
}

export interface AppendEventParams {
  readonly type: string;
  readonly actor: { readonly kind: string; readonly id: string };
  readonly subject: { readonly kind: string; readonly id: string };
  readonly payload: Readonly<Record<string, unknown>>;
  readonly refs: ReadonlyArray<{ readonly kind: string; readonly id: string }>;
  readonly traceId: string;
  readonly causeEventId?: string | null;
}

export interface AppendAuditParams {
  readonly actorKind: string;
  readonly actorId: string;
  readonly action: string;
  readonly targetKind: string;
  readonly targetId: string;
  readonly decision: "allow" | "deny";
  readonly reason: string;
  readonly traceId: string;
  readonly eventId?: string | null;
  readonly onBehalfOf?: string | null;
  readonly recordedBy?: string;
  readonly delegationRef?: string | null;
}

export interface CreateProjectInput {
  readonly key?: string;
  readonly name: string;
  readonly type: "code" | "content" | "ops" | "mixed";
  readonly contentKind?: "video" | "article" | null;
  readonly rootPath?: string | null;
  readonly defaultBotId?: string | null;
}

/**
 * Explicit persistent non-project marker for the flagship daily-control session.
 * A session carrying this key must never be auto-attached to a project by cwd (ordinary
 * sessions keep their original cwd auto-match behavior). The value is persisted in
 * `sf_sessions.session_key`; omitting `sessionKey` on a later upsert keeps the stored value.
 */
export const DAILY_FLAGSHIP_SESSION_KEY = "daily:flagship";

export interface UpsertSessionInput {
  readonly host: string;
  readonly sessionId: string;
  readonly botId?: string | null;
  readonly projectId?: string | null;
  readonly streamId?: string | null;
  readonly parentSessionUid?: string | null;
  readonly cwd?: string | null;
  readonly title?: string | null;
  readonly status?: "opening" | "active" | "idle" | "closed" | "lost";
  readonly closeReason?: string | null;
  readonly skipAutoMatch?: boolean;
  /** Optional persistent session key; undefined keeps the stored value, null clears it. */
  readonly sessionKey?: string | null;
}

export interface PostRoomMessageInput {
  readonly roomId: string;
  readonly sessionUid?: string | null;
  readonly botId?: string | null;
  readonly actor: string;
  readonly kind?: "broadcast" | "handoff" | "status" | "decision";
  readonly body: string;
  readonly refs?: readonly string[];
  /** Optional image attachments; persisted as JSON in `sf_room_messages.attachments_json`. */
  readonly attachments?: readonly RoomMessageAttachment[];
  readonly threadId?: string | null;
  readonly hopCount?: number;
  readonly mentions?: readonly string[];
  readonly deliveryStatus?: RoomMessageDeliveryStatus;
  readonly deliveryDetail?: Record<string, unknown>;
  readonly dispatch?: boolean;
}

export interface AssignProjectRoleInput {
  readonly projectKey: string;
  readonly botId: string;
  readonly role: ProjectMemberRole;
  readonly streamId?: string | null;
  readonly sessionUid?: string | null;
  /** v3.1 — explicit session title (会话名); mandatory on every provisioning entry. */
  readonly sessionTitle?: string | null;
  readonly presetId?: string | null;
  readonly title?: string;
  readonly assignedBy: string;
  /**
   * Internal orchestration intent (never accepted from HTTP/UI input).
   * `"new-seat"` lets the quick-new-session path give a freshly spawned worker its own active
   * seat even when the same partner already has active worker seats in this project/stream.
   * Omitted or `"reuse-slot"` keeps the legacy slot-rebind semantics; PM/leader are unaffected.
   */
  readonly seatIntent?: "reuse-slot" | "new-seat";
}

export interface CreateGoalProposalInput {
  readonly projectKey: string;
  readonly title: string;
  readonly proposedContent: string;
  readonly rationale?: string;
  readonly sourceMessageId?: string | null;
  readonly proposedByKind?: "bot" | "human" | "panel";
  readonly proposedById: string;
}

export type AttentionKind =
  | "stuck"
  | "ready"
  | "done"
  | "review"
  | "approval"
  | "alert"
  | "digest";

export type AttentionTargetKind = "human" | "bot" | "router" | "session" | "panel";

export type AttentionStatus =
  | "open"
  | "delivered"
  | "acked"
  | "snoozed"
  | "dismissed"
  | "escalated"
  | "expired"
  | "suppressed";

export type AttentionDeliveryMode = "immediate" | "digest" | "silent";

export interface AttentionItemView {
  readonly attentionId: string;
  readonly kind: AttentionKind;
  readonly targetKind: AttentionTargetKind;
  readonly targetId: string;
  readonly sourceKind: string;
  readonly sourceId: string;
  readonly projectId: string | null;
  readonly priority: number;
  readonly status: AttentionStatus;
  readonly deliveryMode: AttentionDeliveryMode;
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

export interface AttentionStateView {
  readonly targetKind: AttentionTargetKind;
  readonly targetId: string;
  readonly topicKey: string;
  readonly consecutiveDismissals: number;
  readonly lastDismissedAt: string | null;
  readonly downgradeLevel: number;
  readonly updatedAt: string;
}

export interface EnqueueAttentionInput {
  readonly kind: AttentionKind;
  readonly targetKind: AttentionTargetKind;
  readonly targetId: string;
  readonly sourceKind?: string;
  readonly sourceId?: string;
  readonly projectId?: string | null;
  readonly priority?: number;
  readonly deliveryMode?: AttentionDeliveryMode;
  readonly reason: string;
  readonly dedupKey?: string;
  readonly topicKey?: string;
  readonly dueAt?: string | null;
  readonly expiresAt?: string | null;
}

export interface EnqueueAttentionResult {
  readonly item: AttentionItemView;
  readonly downgradeLevel: number;
  readonly deduplicated: boolean;
}

export interface UpdateAttentionStatusPatch {
  readonly reason?: string;
  readonly deliveryMode?: AttentionDeliveryMode;
  readonly digestId?: string | null;
}

export interface ListAttentionFilter {
  readonly status?: AttentionStatus;
  readonly projectId?: string | null;
  readonly targetKind?: AttentionTargetKind;
  readonly targetId?: string;
  readonly topicKey?: string;
  readonly limit?: number;
}

// ── v2.5 Corpus v3 & Managed Storage Port DTOs ───────────────────────────────
// Canonical DTOs live in `corpus-v3.ts`, `decision-evolution.ts`, and `executors-policy.ts`;
// keep port aliases exported for 100% backward compatibility with zero mirrored definitions.
export type CorpusCascadeSearchPortParams = CorpusCascadeSearchParams;
export type CorpusCascadeHitView = CorpusCascadeHit;
export type CorpusCascadeSearchPortResult = CorpusCascadeSearchResult;
export type CorpusSegmentDetailView = CorpusSegmentDetail;
export type CorpusSegmentWithContextView = CorpusSegmentWithContext;
export type CorpusStorageStatsView = CorpusStorageStats;
export type CorpusFtsIntegrityView = CorpusFtsIntegrityResult;
export type CorpusSourceWatermarkPortView = CorpusSourceWatermarkView;
export type CorpusAdapterStateView = CorpusAdapterStateRow;
export type MarkSessionAnalystPortResult = MarkSessionAnalystResult;
export type BackupCorpusVolumeSummaryView = BackupCorpusVolumeSummary;
export type RunOnlineBackupPortOptions = RunOnlineBackupOptions;
export type TieredBackupManifestPortView = TieredBackupManifestView;

export type StartRelocationPortResult =
  | { readonly ok: true; readonly job: RelocationJobView }
  | {
      readonly ok: false;
      readonly code: string;
      readonly message: string;
      readonly activeJobId?: string;
      readonly issues?: readonly string[];
    };

export type RestoreMissingVaultDocPortResult =
  | {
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
  | { readonly ok: false; readonly code: string; readonly message: string };

export type ConfirmDeleteMissingVaultDocPortResult =
  | {
      readonly ok: true;
      readonly docId: string;
      readonly rootFingerprint: string;
      readonly relPath: string;
      readonly reason: string;
      readonly deletedBy: string;
      readonly tombstonedAt: string;
    }
  | { readonly ok: false; readonly code: string; readonly message: string };

export type RebindMissingVaultRootPortResult =
  | {
      readonly ok: true;
      readonly rootFingerprint: string;
      readonly newRootPath: string;
      readonly status: "active";
      readonly reboundBy: string;
      readonly reboundAt: string;
      readonly reconcileReport: StorageReconcileReport;
    }
  | { readonly ok: false; readonly code: string; readonly message: string };

export interface StoragePort {
  readonly dataDir: string;
  getMigrationHealth(): {
    readonly control: DbMigrationHealth;
    readonly memory: DbMigrationHealth;
    readonly corpus: DbMigrationHealth;
  };
  /** Recomputes & re-memoizes migration health (relocation / explicit refresh only). */
  refreshMigrationHealth(): {
    readonly control: DbMigrationHealth;
    readonly memory: DbMigrationHealth;
    readonly corpus: DbMigrationHealth;
  };
  /** Single-row primary-key read of `sf_meta.schema_edition` (~0.02 ms, no COUNT(*) scan). */
  getSchemaEdition(): string;
  getOverviewCounts(): OverviewSummary;
  // ── v2.6 strongly-consistent generation counters (engine read cache) ──
  getGenerations(): StorageGenerations;
  bumpCorpusGen(writeSeq?: number): void;
  /** Analyst session id/uid set (control ∪ corpus), memoized per `(controlGen, corpusGen)`. */
  getAnalystSessionKeySet(): ReadonlySet<string>;
  /** Tombstone key set with `host\0session_id` keys, memoized per `corpusGen`. */
  getTombstoneKeySet(): ReadonlySet<string>;
  getMemoryHashVectors(): { readonly contentVector?: string; readonly bodyVector?: string };
  iterateAllEvents(): Iterable<StoredEventRow>;
  hasEtlReceipt(): boolean;
  appendEvent(params: AppendEventParams): { readonly seq: number; readonly eventId: string; readonly hash: string };
  appendAudit(params: AppendAuditParams): { readonly auditId: string };
  runControlTx<T>(fn: () => T): T;
  runMemoryTx<T>(fn: () => T): T;
  getSetting(key: string): Record<string, unknown> | null;
  setSetting(key: string, value: Record<string, unknown>, updatedBy: string): void;

  // ── M1: Projects, Goals, Streams, Sessions, Presence, Timelines, Rooms ──
  getFlagshipBot(): { readonly botId: string; readonly name: string } | null;
  listBotsBrief(): readonly BotBriefView[];
  listProjects(): readonly ProjectSummaryView[];
  getProjectDetail(projectKey: string): ProjectDetailView | null;
  /** Side-effect-free project status read (`active` | `paused` | `archived`), null when missing. */
  getProjectStatusById(projectId: string): string | null;
  createProject(input: CreateProjectInput): ProjectSummaryView;
  updateProject(projectKey: string, patch: UpdateProjectInput): ProjectSummaryView | null;
  deleteProject(projectKey: string): DeleteProjectResult | null;
  bindProjectRoot(projectKey: string, rootPath: string | null): ProjectSummaryView | null;
  listProjectRoots(projectId: string): readonly ProjectRootView[];
  /**
   * v3.1 KR evidence: materialize a project session's own workspace cwd as a real
   * `sf_project_roots` row so path evidence can reference a stable `rootId` (FK).
   * Idempotent by project + normalized path: an existing root row is reused regardless of
   * its purpose; otherwise inserts purpose='artifacts' with a label such as 「会话工作区」.
   * Returns null when the path is not an existing absolute directory (or project missing).
   * Never called from read paths — only submit / accept / reverify materialize.
   */
  ensureSessionWorkspaceRoot(projectId: string, path: string, label?: string): ProjectRootView | null;
  /**
   * All project-bound sessions' non-empty cwds (including closed / archived history),
   * active-first then most-recently-seen, deduped by normalized path. Used to derive the
   * default KR evidence roots from each session's own workspace.
   */
  listProjectSessionWorkspaceCwds(projectId: string): readonly string[];
  addProjectRoot(params: {
    readonly projectKey: string;
    readonly path: string;
    readonly label?: string;
    readonly streamId?: string | null;
    readonly addedBy: string;
    readonly purpose?: "workspace" | "artifacts";
  }): ProjectRootView | null;
  removeProjectRoot(projectKey: string, rootId: string): boolean;
  createStream(params: {
    readonly projectKey: string;
    readonly name: string;
    readonly description?: string;
    readonly leaderBotId?: string | null;
    readonly weight?: number;
    readonly actorId: string;
  }): StreamView | null;
  /** v3.1 compensation: hard-delete a just-created stream (leader provisioning rollback only). */
  deleteStream(projectKey: string, streamId: string): boolean;
  updateStreamLeader(projectKey: string, streamId: string, leaderBotId: string | null, leaderSessionUid?: string | null): StreamView | null;
  setProjectGovernance(
    projectKey: string,
    patch: { readonly defaultBotId?: string | null; readonly leaderQuestionIntercept?: boolean },
  ): ProjectSummaryView | null;
  listKeyResults(projectId: string): readonly ProjectKeyResultView[];
  upsertKeyResult(params: {
    readonly projectKey: string;
    readonly krId?: string;
    readonly streamId?: string | null;
    readonly title: string;
    readonly acceptance?: string;
    readonly status?: ProjectKeyResultView["status"];
    readonly ownerBotId?: string | null;
    readonly progressPct?: number;
    readonly actorId: string;
  }): ProjectKeyResultView | null;
  deleteKeyResult(krId: string): boolean;
  ensureSteeringRoom(projectId: string, actorId: string): RoomView;
  createQuestionTicket(params: {
    readonly projectId: string | null;
    readonly streamId: string | null;
    readonly sourceSessionUid: string | null;
    readonly sourceHostSessionId: string;
    readonly sourceBotId: string | null;
    readonly leaderBotId: string | null;
    readonly leaderSessionUid: string | null;
    readonly dshCallId?: string | null;
    readonly questions: readonly QuestionItemSpec[];
    readonly status?: QuestionTicketStatus;
  }): QuestionTicketView;
  listQuestionTickets(filter?: {
    readonly projectId?: string | null;
    readonly status?: QuestionTicketStatus;
    readonly limit?: number;
  }): readonly QuestionTicketView[];
  getQuestionTicket(ticketId: string): QuestionTicketView | null;
  escalateQuestionTicket(params: {
    readonly ticketId: string;
    readonly target: "pm" | "human";
    readonly leaderContext: string;
    readonly recommendation?: string;
    readonly actorKind: string;
    readonly actorId: string;
  }): QuestionTicketView | null;
  resolveQuestionTicket(params: {
    readonly ticketId: string;
    readonly status: "answered" | "aborted" | "timed_out";
    readonly answers?: readonly QuestionAnswerItem[] | null;
    readonly handledByKind?: string;
    readonly handledById?: string;
  }): QuestionTicketView | null;
  patrolProject(projectKey: string): ProjectPatrolReport | null;
  saveProjectGoal(projectKey: string, title: string, content: string, author: string): DocRecordView | null;
  readDocContent(docId: string): { readonly doc: DocRecordView; readonly content: string } | null;
  updateStreamWeight(projectKey: string, streamId: string, weight: number, updatedBy: string): boolean;

  upsertSession(input: UpsertSessionInput): SessionView;
  getSessionByUid(sessionUid: string): SessionView | null;
  getSessionByHostId(host: string, hostSessionId: string): SessionView | null;
  getHostSessionIdByUid(sessionUid: string): string | null;
  /**
   * v2.8 会话身份分级：镜像 DSH 侧栏的「已归档 / 空壳」状态到根会话行。
   * `undefined` 保留原值；返回是否命中一行。
   */
  markSessionHostFlags(
    hostSessionId: string,
    flags: { readonly archived?: boolean; readonly blank?: boolean },
  ): boolean;
  listSessions(filter?: { readonly projectId?: string | null; readonly unassignedOnly?: boolean }): readonly SessionView[];
  listSessionsByBot(botId: string): readonly SessionView[];
  /** v2.10: unfiltered batch lookup for steering session links (includes archived rows). */
  listSessionsForLinks(query: { readonly sessionUids?: readonly string[]; readonly hostSessionIds?: readonly string[] }): readonly SessionView[];
  claimSessionToProject(sessionUid: string, projectId: string, streamId?: string | null): SessionView | null;
  unclaimSessionFromProject(sessionUid: string): SessionView | null;
  switchSessionBot(sessionUid: string, botId: string): SessionView | null;
  upsertTimelineLink(params: {
    readonly dshSessionId: string;
    readonly dshTreeId: string;
    readonly treeTitle: string;
    readonly treeCreatedAt?: string | null;
    readonly treeUpdatedAt?: string | null;
    readonly metrics: TimelineMeasure;
  }): TimelineLinkView;
  removeTimelineTree(params: {
    readonly dshSessionId: string;
    readonly dshTreeId: string;
  }): boolean;

  upsertPresence(params: {
    readonly sessionUid: string;
    readonly writeScopes?: readonly string[];
    readonly activeFiles?: readonly string[];
    readonly status?: "active" | "idle" | "ended";
  }): PresenceView | null;
  getPresenceBySession(sessionUid: string): PresenceView | null;
  listPresence(projectId?: string | null): readonly PresenceView[];

  createRoom(projectId: string | null, name: string, topic: string, createdBy: string): RoomView;
  getRoomById(roomId: string): RoomView | null;
  listRooms(projectId?: string | null): readonly RoomView[];
  postRoomMessage(input: PostRoomMessageInput): RoomMessageView | null;
  listRoomMessages(
    roomId: string,
    limit?: number,
    options?: { readonly threadId?: string | null },
  ): readonly RoomMessageView[];
  /** Wave2 outbox reconciliation: rows left `pending` before this boot (host-only). */
  listPendingRoomMessages?(limit?: number, createdBefore?: string): readonly RoomMessageView[];
  getRoomSteeringHopStats(
    roomId: string,
    threadId?: string | null,
    beforeMessageId?: string | null,
  ): RoomSteeringHopStats;
  getRoomMessage(messageId: string): RoomMessageView | null;
  updateRoomMessageDelivery(
    messageId: string,
    deliveryStatus: RoomMessageDeliveryStatus,
    deliveryDetail: Record<string, unknown>,
  ): RoomMessageView | null;

  // ── M1 Governance: Project Role Memberships & Human-Gated Goal Proposals ──
  listProjectMemberships(
    projectKeyOrId: string,
    options?: { readonly includeInactive?: boolean },
  ): readonly ProjectMembershipView[];
  getProjectMembership(membershipId: string): ProjectMembershipView | null;
  findMembershipsBySessionUid(sessionUid: string): readonly ProjectMembershipView[];
  assignProjectRole(params: AssignProjectRoleInput): ProjectMembershipView | null;
  bindMembershipSession(membershipId: string, sessionUid: string | null): ProjectMembershipView | null;
  removeProjectMembership(projectKeyOrId: string, membershipId: string): boolean;

  listGoalProposals(projectKeyOrId: string, status?: GoalProposalStatus): readonly GoalProposalView[];
  getGoalProposal(proposalId: string): GoalProposalView | null;
  createGoalProposal(params: CreateGoalProposalInput): GoalProposalView | null;
  settleGoalProposal(
    proposalId: string,
    decision: "approved" | "rejected",
    actorId: string,
    note?: string,
  ): { readonly proposal: GoalProposalView; readonly appliedDoc: DocRecordView | null } | null;

  // ── v3.1 KR governance: Owner-gated definitions & delivery evidence references ──
  getKeyResult(krId: string): ProjectKeyResultView | null;
  listKrProposals(projectKeyOrId: string, status?: KrProposalStatus): readonly KrProposalView[];
  getKrProposal(proposalId: string): KrProposalView | null;
  createKrProposal(params: KrProposalCreateInput): KrProposalView | null;
  rejectKrProposal(proposalId: string, actorId: string, note: string): KrProposalView | null;
  settleKrProposalApproval(
    proposalId: string,
    actorId: string,
    edits: KrProposalEdits | null,
    note: string,
  ): KrSettleProposalStoreResult | null;
  adoptLegacyKr(
    params: KrAdoptLegacyStoreInput,
  ): { readonly proposal: KrProposalView; readonly keyResult: ProjectKeyResultView } | null;
  createKr(params: KrCreateStoreInput): ProjectKeyResultView | null;
  updateKrDefinition(params: KrUpdateDefinitionStoreInput): ProjectKeyResultView | null;
  getKrDelivery(deliveryId: string): KrDeliveryView | null;
  listKrDeliveries(krId: string): readonly KrDeliveryView[];
  listKrDeliveriesByProject(projectId: string): readonly KrDeliveryView[];
  submitKrDeliveryRow(
    params: KrDeliverySubmitStoreInput,
  ): { readonly delivery: KrDeliveryView; readonly keyResult: ProjectKeyResultView };
  acceptKrDeliveryRow(params: {
    readonly krId: string;
    readonly deliveryId: string;
    readonly actorId: string;
    readonly note: string;
  }): KrAcceptDeliveryStoreResult;
  rejectKrDeliveryRow(params: {
    readonly krId: string;
    readonly deliveryId: string;
    readonly actorId: string;
    readonly note: string;
  }): { readonly delivery: KrDeliveryView; readonly keyResult: ProjectKeyResultView };
  withdrawKrDeliveryRow(params: {
    readonly deliveryId: string;
    readonly actorId: string;
  }): { readonly delivery: KrDeliveryView; readonly keyResult: ProjectKeyResultView };
  updateKrDeliveryCheck(
    deliveryId: string,
    patch: { readonly validationStatus: "valid" | "invalid"; readonly validation: Record<string, unknown>; readonly checkedAt: string },
  ): KrDeliveryView | null;
  retireKrRow(params: { readonly krId: string; readonly actorId: string }): ProjectKeyResultView | null;
  reopenKrRow(params: { readonly krId: string; readonly actorId: string }): ProjectKeyResultView | null;
  listKrNudgeCandidates(
    projectKeyOrId: string | null,
    options?: { readonly now?: string; readonly staleAfterHours?: number },
  ): readonly KrNudgeCandidateView[];

  // ── v3.1 Patrol follow-ups (persistent, owner-gated) ─────────────────────
  getPatrolFollowup(followupId: string): PatrolFollowupView | null;
  getActivePatrolFollowup(projectId: string, conditionKey: string): PatrolFollowupView | null;
  listPatrolFollowups(
    projectId: string,
    options?: { readonly status?: "active" | "all" },
  ): readonly PatrolFollowupView[];
  listPatrolFollowupUrges(followupId: string): readonly PatrolUrgeView[];
  insertPatrolFollowup(input: PatrolFollowupInsertInput): PatrolFollowupView | null;
  insertPatrolFollowupUrge(params: {
    readonly followupId: string;
    readonly urgeNo: number;
    readonly messageId: string | null;
    readonly actorId: string;
    readonly createdAt: string;
  }): void;
  updatePatrolFollowupAfterMessage(params: {
    readonly followupId: string;
    readonly messageId: string;
    readonly threadId: string;
    readonly urgeCount: number;
    readonly lastUrgedAt: string;
    readonly status: PatrolFollowupStatus;
    readonly updatedAt: string;
  }): void;
  updatePatrolFollowupDeliveryState(params: {
    readonly followupId: string;
    readonly status?: PatrolFollowupStatus;
    readonly lastDeliveryStatus: string | null;
    readonly lastError: string | null;
    readonly updatedAt: string;
  }): void;
  updatePatrolFollowupResponse(params: {
    readonly followupId: string;
    readonly status: "goal_formed" | "explained";
    readonly goalRefKind: "key_result" | null;
    readonly goalRefId: string | null;
    readonly explanation: string;
    readonly responseByBotId: string;
    readonly responseAt: string;
    readonly responseMessageId: string | null;
    readonly threadId?: string | null;
    readonly lastDeliveryStatus: string | null;
    readonly lastError: string | null;
    readonly updatedAt: string;
  }): void;
  closePatrolFollowupRow(params: {
    readonly followupId: string;
    readonly actorId: string;
    readonly closeReason: PatrolCloseReason;
    readonly closeNote: string;
    readonly closedAt: string;
  }): boolean;

  // ── M2: BOT x Function Binary Ontology, Writers, Cases & Skills ─────────
  listBots(): readonly BotDetailView[];
  getBotDetail(botId: string): BotDetailView | null;
  createBot(
    input: {
      readonly name: string;
      readonly kind?: BotKind;
      readonly scopeKind?: "project" | "org";
      readonly scopeId?: string;
      readonly roleKey?: string | null;
      readonly personaRef?: string | null;
      readonly whenText?: string;
      readonly expectedText?: string;
      readonly avoidText?: string;
      readonly promptContent?: string;
      readonly owner?: string | null;
    },
    actorId: string,
  ): BotDetailView;
  updateBotVersion(
    botId: string,
    input: {
      /** Omitted inherits the current profile; an empty string explicitly clears it. */
      readonly profileBio?: string;
      readonly whenText?: string;
      readonly expectedText?: string;
      readonly avoidText?: string;
      readonly promptContent?: string;
      readonly personaRef?: string | null;
    },
    actorId: string,
  ): BotDetailView | null;
  /** v3.1 owner-only BOT rename: updates `sf_bots.name` only (never bumps version). */
  renameBot(botId: string, name: string): BotDetailView | null;
  freezeBotAvoid(botId: string, actorId: string): BotDetailView | null;
  setFlagshipBot(botId: string): BotDetailView | null;
  acquireBotWriter(botId: string, sessionUid: string, ttlMs?: number):
    | { readonly ok: true; readonly writer: BotWriterView }
    | { readonly ok: false; readonly code: string; readonly message: string };
  transferBotWriter(botId: string, fromSessionUid: string, toSessionUid: string, reason: string, ttlMs?: number):
    | { readonly ok: true; readonly writer: BotWriterView }
    | { readonly ok: false; readonly code: string; readonly message: string };
  takeoverBotWriter(botId: string, toSessionUid: string, reason: string, force?: boolean, ttlMs?: number):
    | { readonly ok: true; readonly writer: BotWriterView }
    | { readonly ok: false; readonly code: string; readonly message: string };
  releaseBotWriter(botId: string, fromSessionUid: string, reason: string):
    | { readonly ok: true; readonly writer: BotWriterView }
    | { readonly ok: false; readonly code: string; readonly message: string };
  mountBotFunction(botId: string, functionId: string, note: string, actorId: string): boolean;
  unmountBotFunction(botId: string, functionId: string, actorId: string): boolean;
  /**
   * Server-internal native preset replacement ONLY: mounts even when the function is `review` /
   * `draft` (mirrors the first-run factory preset contract that mounts unpublished role functions).
   * Never reachable from HTTP — the public `mountBotFunction` keeps its FUNCTION_NOT_PUBLISHED guard.
   */
  mountBotFunctionForNativePreset(botId: string, functionId: string, note: string, actorId: string): boolean;
  /** Owner-confirmed native preset replacement ONLY: soft-retire one BOT (row kept for session FKs). */
  retireBot(botId: string, actorId: string, reason?: string): BotDetailView | null;
  /** Owner-confirmed native preset replacement ONLY: re-activate a paused (never retired) BOT. */
  reactivateBot(botId: string, actorId: string): BotDetailView | null;
  /**
   * Owner-confirmed native preset replacement ONLY: create or replace one target Function with the
   * new seed body/steps/boundary/metadata. Published seeds publish through the trusted cold-start
   * replacement path; review/draft seeds stay unpublished. Server-internal: no HTTP route exists.
   */
  replaceFunctionForNativePreset(seed: NativePresetFunctionSeed, actorId: string): NativePresetFunctionResult;
  /**
   * Owner-confirmed native preset replacement ONLY (explicit `removeNonTargetFunctions: true`):
   * physically deletes the given non-target `sf_functions` rows inside the caller's control
   * transaction. Every child table references `sf_functions` with `ON DELETE CASCADE`
   * (revisions -> steps, ops, relations, cases, scope aliases, outcome samples, mount history).
   * Refuses when the connection does not enforce foreign keys, when any target id still has an
   * active mount, or when `PRAGMA foreign_key_check` is non-empty after the delete. Server-internal:
   * no HTTP route and no tools/panel surface reaches this method.
   */
  deleteFunctionsForNativePreset(functionIds: readonly string[]): number;
  /**
   * P2-3: persona-file write journal for the owner-confirmed replacement transaction. The engine
   * begins tracking before the control-DB transaction, takes the records in `finally`, and on
   * rollback deletes only files that were newly created by this transaction and are unreferenced
   * by `sf_docs` afterwards (pre-existing/referenced files are never touched).
   */
  beginPersonaWritesTracking(): void;
  takePersonaWritesTracking(): readonly PersonaWriteRecord[];
  cleanupOrphanedPersonaWrites(records: readonly PersonaWriteRecord[]): PersonaWriteCleanupResult;

  listFunctions(filter?: { readonly status?: FunctionStatus }): readonly FunctionBriefView[];
  getFunctionDetail(functionIdOrSlug: string): FunctionDetailView | null;
  listPublishedFunctionsDetailed(): readonly FunctionDetailView[];
  /** v2.9: auto-draft trigger reads the confirmed scope -> Function mapping (read-only). */
  findLinkedFunctionForScope(scopeId: string): { readonly functionId: string; readonly name: string } | null;
  /** v2.9: latest function_draft task timestamp (any status) + whether one is queued/running. */
  getFunctionDraftTaskState(scope: string): { readonly lastTaskAt: string | null; readonly activeTask: boolean };
  /** v2.9 Y2: per-Function one-time auto-draft watermark (sf_meta). */
  getFunctionDraftWatermark(functionId: string): string | null;
  setFunctionDraftWatermark(functionId: string, iso: string): void;
  createFunction(
    input: {
      readonly slug: string;
      readonly name: string;
      readonly summary: string;
      readonly level?: FunctionLevel;
      readonly covers?: readonly string[];
      readonly doesNotCover?: readonly string[];
      readonly body?: string;
      readonly steps?: readonly FunctionStepDraft[];
      readonly status?: FunctionStatus;
      readonly ownerBotId?: string | null;
    },
    actorId: string,
  ): FunctionDetailView;
  importFunctionPackage(pkg: FunctionPackage, actorId: string, publishImmediately?: boolean): FunctionDetailView;
  getFunctionRevision(revisionId: string): FunctionRevisionView | null;
  findFunctionsReferencingMemory(entryId: string): readonly string[];
  createFunctionRevisionDraft(
    functionId: string,
    input: CreateFunctionRevisionDraftInput,
    actorId: string,
  ): FunctionRevisionView | null;
  updateFunctionRevisionDraft(
    revisionId: string,
    patch: UpdateFunctionRevisionDraftPatch,
    actorId: string,
  ):
    | { readonly ok: true; readonly revision: FunctionRevisionView }
    | { readonly ok: false; readonly code: string; readonly message: string };
  submitFunctionRevisionProposal(
    revisionId: string,
    actorId: string,
  ):
    | { readonly ok: true; readonly revision: FunctionRevisionView }
    | { readonly ok: false; readonly code: string; readonly message: string };
  publishFunctionRevision(
    revisionId: string,
    actorId: string,
    approvalId?: string | null,
    options?: {
      readonly requirePrediction?: boolean;
      readonly trustedProposalKind?: "improve" | "deprecate" | "merge";
    },
  ):
    | { readonly ok: true; readonly detail: FunctionDetailView; readonly revision: FunctionRevisionView }
    | { readonly ok: false; readonly code: string; readonly message: string };
  mergeFunctions(
    input: MergeFunctionsInput,
  ):
    | { readonly ok: true; readonly result: MergeFunctionsResult }
    | { readonly ok: false; readonly code: string; readonly message: string };
  setFunctionStatus(functionId: string, status: FunctionStatus, actorId: string, reason?: string): FunctionDetailView | null;
  recordFunctionOutcome(
    functionId: string,
    success: boolean,
    note: string,
    actor: string,
    options?: FunctionOutcomeRecordOptions,
  ): FunctionOutcomeRecordResult | null;
  /** ADR-4: rolling-window count of ledger samples attributed to one actor (silent-sampling cap). */
  countFunctionOutcomeSamplesByActorSince(actorId: string, sinceIso: string): number;
  rollbackFunctionRevision(params: {
    readonly functionId: string;
    readonly targetRevisionId: string;
    readonly expectedCurrentRevisionId: string;
    readonly reason: string;
    readonly actorId: string;
  }):
    | { readonly ok: true; readonly detail: FunctionDetailView; readonly fromRevisionId: string; readonly toRevisionId: string }
    | { readonly ok: false; readonly code: string; readonly message: string };
  addFunctionCase(
    functionId: string,
    input: {
      readonly kind: FunctionCaseKind;
      readonly sourceKind: FunctionCaseSource;
      readonly sourceRef?: string;
      readonly title: string;
      readonly input?: Record<string, unknown>;
      readonly expectedBehavior: string;
      readonly avoidBehavior?: string;
    },
    actorId: string,
  ): FunctionCaseView | null;

  // ── M3: Search, 2-Hop Provenance, Memory Privacy, Vault Batch & Push ────
  writeMemory(input: {
    readonly scopeKind: MemoryScopeKind;
    readonly scopeId: string;
    readonly kind: MemoryEntryView["kind"];
    readonly title: string;
    readonly body: string;
    readonly tags?: readonly string[];
    readonly sourceRefs?: readonly unknown[];
    readonly aiVisible?: boolean;
    readonly supersedesEntryId?: string | null;
    readonly decayClass?: MemoryDecayClass;
    readonly createdByKind: "human" | "bot" | "worker" | "system";
    readonly createdById: string;
    readonly origin?: "human" | "bot" | "import";
    readonly traceId?: string;
  }):
    | { readonly ok: true; readonly entry: MemoryEntryView; readonly deduplicated: boolean }
    | { readonly ok: false; readonly code: string; readonly message: string };
  getMemoryDetail(entryId: string): MemoryEntryView | null;
  listMemories(filter?: {
    readonly scopeKind?: string;
    readonly kind?: string;
    readonly aiVisibleOnly?: boolean;
    readonly limit?: number;
  }): readonly MemoryEntryView[];
  listBotSharedMemories(botId: string, limit?: number): readonly MemoryEntryView[];
  setMemoryAiVisible(entryId: string, aiVisible: boolean): MemoryEntryView | null;
  /**
   * v2.7 C2 (#5) — permanent forgetting (human-gated at the engine layer).
   * Marks `status = 'forgotten'`, drops FTS + graph rows, writes an immutable tombstone.
   */
  forgetMemory(params: {
    readonly entryId: string;
    readonly reason: string;
    readonly actorId: string;
  }):
    | {
        readonly ok: true;
        readonly entry: MemoryEntryView;
        readonly tombstoneEntryId: string;
        readonly forgottenAt: string;
        readonly ftsRowsDeleted: number;
        readonly linksRemoved: number;
        readonly contentHash: string;
      }
    | { readonly ok: false; readonly code: string; readonly message: string };

  searchFederated(params: {
    readonly query: string;
    readonly caller: "human" | "ai";
    /** Owner's companion preview. AI-visible, shared knowledge only, no corpus or access side effects. */
    readonly sharedPreview?: boolean;
    readonly includeCorpus?: boolean;
    readonly scopeKind?: string;
    readonly scopeId?: string;
    readonly limit?: number;
    readonly liveSessionHits?: readonly FederatedSearchHit[];
    readonly extraCorpusHits?: readonly FederatedSearchHit[];
    readonly allowOwnerPrivateCorpus?: boolean;
    /** v2.8：默认 false（排除子代理语料）；显式 true 才纳入。 */
    readonly includeSubagentCorpus?: boolean;
    readonly actorId?: string | null;
    readonly botId?: string | null;
    readonly sessionUid?: string | null;
  }):
    | { readonly ok: true; readonly data: FederatedSearchResponse }
    | { readonly ok: false; readonly code: string; readonly message: string };
  resolveProvenance2Hop(kind: ProvenanceNodeKind, id: string): ProvenanceGraph | null;

  listVaultDocs(filter?: {
    readonly query?: string;
    readonly aiVisibleOnly?: boolean;
    readonly limit?: number;
  }): readonly VaultDocSummaryView[];
  getVaultDocDetail(docId: string): VaultDocDetailView | null;
  setVaultDocAiVisible(docId: string, aiVisible: boolean): VaultDocDetailView | null;
  listVaultBrokenLinks(): readonly VaultBrokenLinkView[];
  ingestVaultBatch(params: {
    readonly sourceKind: VaultImportBatchView["sourceKind"];
    readonly sourceLabel: string;
    readonly files: ReadonlyArray<{ readonly relPath: string; readonly content: string; readonly aiVisible?: boolean }>;
    readonly actorId: string;
  }): VaultImportBatchView;
  listVaultImportBatches(): readonly VaultImportBatchView[];
  rollbackVaultImportBatch(batchId: string, reason: string): VaultImportBatchView | null;
  // v3.1 Personal Knowledge Base editor & owner trash (all mutations are owner-gated at the engine)
  createVaultDoc(params: {
    readonly relPath: string;
    readonly content: string;
    readonly aiVisible?: boolean;
    readonly actorId: string;
  }): VaultDocCreateResult;
  updateVaultDocContent(params: {
    readonly docId: string;
    readonly baseSha256: string;
    readonly content: string;
    readonly mode: "source" | "body";
    readonly actorId: string;
  }): VaultDocEditResult;
  moveVaultDoc(params: {
    readonly docId: string;
    readonly relPath: string;
    readonly expectedRelPath?: string;
    readonly baseVersion?: number;
    readonly actorId: string;
  }): VaultDocCreateResult;
  trashVaultDoc(params: {
    readonly docId: string;
    readonly baseSha256?: string;
    readonly reason?: string;
    readonly actorId: string;
  }): VaultTrashResult;
  listVaultTrash(): readonly VaultTrashEntryView[];
  restoreVaultTrash(trashId: string, actorId: string): VaultTrashRestoreResult;
  purgeVaultTrash(params: {
    readonly trashId: string;
    readonly confirm: boolean;
    readonly reason?: string;
    readonly actorId: string;
  }): VaultTrashPurgeResult;
  listVaultTags(limit?: number): readonly VaultTagStatView[];
  backfillVaultTags(): VaultTagBackfillResult;
  linkMemories(input: LinkMemoriesInput): LinkMemoriesResult;
  buildMemoryLinksBatch(input?: BuildMemoryLinksBatchInput): BuildMemoryLinksBatchResult;
  getDualBrainGraph(params?: DualBrainGraphParams): DualBrainGraphView;

  assembleInjectContext(params: {
    readonly botId: string;
    readonly projectId?: string | null;
    readonly sessionUid?: string | null;
    readonly query?: string;
    readonly maxMemories?: number;
    readonly mode?: InjectContextMode;
  }): InjectContextBundle | null;
  evaluatePushCandidates(params: {
    readonly sessionUid?: string;
    readonly projectId?: string | null;
    readonly query?: string;
  }): readonly PushCandidate[];

  // ── M4: DecisionHub, HumanSignalBus & AiTaskWorker Queue ────────────────
  createProposal(input: {
    readonly scopeId: string;
    readonly kind: "rule" | "lesson" | "procedure" | "preference";
    readonly title: string;
    readonly body: string;
    readonly proposedBy: string;
    readonly autoPreflight?: boolean;
    readonly tags?: readonly string[];
    readonly sourceRefs?: readonly unknown[];
    readonly supersedesEntryId?: string | null;
  }): DecisionProposalView;
  runPreflightForProposal(proposalId: string): DecisionProposalView | null;
  getProposal(proposalId: string): DecisionProposalView | null;
  /** Narrow side-effect-free admission decision read (`status`, `ready_state`) without full view materialization. */
  getAdmissionDecisionState(proposalId: string): AdmissionDecisionState | null;
  /** v2.7 B1 — ready proposals for one proposer (used by the analysis-batch ready dispatch). */
  listReadyProposalsByProposer(proposedBy: string, limit?: number): readonly DecisionProposalView[];
  getEvolutionInbox(): EvolutionInboxView;
  /** KPI-2: cumulative distilled-signal page (same predicate as the inbox tab counter). */
  listDistilledSignals(params?: { readonly limit?: number; readonly offset?: number }): EvolutionSignalsPageView;
  adoptProposal(params: {
    readonly proposalId: string;
    readonly editedTitle?: string;
    readonly editedBody?: string;
    readonly note?: string;
    readonly actorId: string;
    readonly admissionNote?: string;
    readonly actorKind?: "human" | "worker" | "bot" | "system";
  }):
    | {
        readonly ok: true;
        readonly proposal: DecisionProposalView;
        readonly publishedEntryId: string;
        readonly wasEdited: boolean;
        readonly signalId: string;
        readonly distilledCaseId: string | null;
      }
    | { readonly ok: false; readonly code: string; readonly message: string };
  rejectProposal(params: {
    readonly proposalId: string;
    readonly reason: string;
    readonly actorId: string;
  }):
    | {
        readonly ok: true;
        readonly proposal: DecisionProposalView;
        readonly signalId: string;
        readonly distilledCaseId: string | null;
        readonly downgradeLevel: number;
      }
    | { readonly ok: false; readonly code: string; readonly message: string };
  snoozeProposal(params: {
    readonly proposalId: string;
    readonly reason?: string;
    readonly actorId: string;
  }):
    | { readonly ok: true; readonly signalId: string; readonly downgradeLevel: number }
    | { readonly ok: false; readonly code: string; readonly message: string };
  /** v2.9: persist / clear the owner-authorized AI delegation state for one admission. */
  setAdmissionAiDelegation(proposalId: string, delegation: AiDelegationView | null): boolean;
  /** v2.9: mark pending delegations as failed when their background task is no longer queued/running. */
  reconcilePendingAiDelegations(): void;
  getAiTask(taskId: string): AiTaskRowView | null;
  recordConversationCaseTag(params: {
    readonly scopeId: string;
    readonly kind: "golden" | "negative";
    readonly title: string;
    readonly excerpt: string;
    readonly note?: string;
    readonly sessionId?: string;
    readonly actorId: string;
  }): { readonly signalId: string; readonly distilledCaseId: string };

  enqueueAiTask(params: {
    readonly kind: string;
    readonly scope?: string;
    readonly payload: Record<string, unknown>;
    readonly estimateUnits?: number;
  }): AiTaskRowView;
  listAiTasks(limit?: number): ReadonlyArray<AiTaskRowView>;
  leaseNextAiTask(options?: {
    readonly staleLeaseMs?: number;
    /** Max consecutive picks allowed for the same scope while other scopes have queued tasks (default 3; 1 = strict round-robin; 0 = legacy created_at FIFO). */
    readonly maxSameScopeConsecutive?: number;
  }): {
    readonly leased: AiTaskRowView | null;
    readonly parkedTaskId?: string;
    readonly reclaimedExpiredCount?: number;
  };
  completeAiTask(taskId: string, actualUnits: number, result: Record<string, unknown>): void;
  parkAiTask(taskId: string, reasonCode: string, detail: Record<string, unknown>): void;
  /**
   * v2.7 B3 — the recovery executor for `parked` AI tasks.
   * `requeue` -> status `queued` + `resolution='unparked'`; `dismiss` -> status `expired` +
   * `resolution='expired'`. Both settle `sf_ai_pending` and refuse non-parked tasks.
   */
  resolveParkedAiTask(
    taskId: string,
    action: "requeue" | "dismiss",
    resolvedBy: string,
    note?: string,
  ):
    | {
        readonly ok: true;
        readonly task: AiTaskRowView;
        readonly action: "requeue" | "dismiss";
        readonly resolution: "unparked" | "expired";
        readonly resolvedAt: string;
        readonly pendingClosed: number;
      }
    | { readonly ok: false; readonly code: string; readonly message: string };
  // v2.7 C6: `recordUnmountFeedbackSignal` removed (see m4 store comment). Unmount records no signal.
  listPendingHighRiskApprovals(): readonly PendingApprovalCardView[];
  decideHighRiskApproval(params: {
    readonly approvalId: string;
    readonly decision: "approved" | "rejected";
    readonly actorId: string;
    readonly note?: string;
  }): boolean;
  getVaultCategoryVocabulary(limit?: number): readonly VaultCategoryVocabularyItem[];
  getAnalysisOverview(): AnalysisOverviewView;
  countActiveAnalysisBatches(): number;
  pullNextAnalysisBatch(params: {
    readonly groupKind: AnalysisGroupKind;
    readonly batchSize?: number;
    readonly analystSessionUid?: string | null;
    readonly order?: "newest" | "oldest";
    readonly includeSubagents?: boolean;
    readonly source?: "backend_runner" | "external_bot";
  }): {
    readonly batch: AnalysisBatchView;
    readonly items: ReadonlyArray<Record<string, unknown>>;
  };
  getAnalysisBatchOwner(batchId: string): {
    readonly batchId: string;
    readonly analystSessionUid: string | null;
    readonly status: string;
  } | null;
  markSessionAnalyst(
    sessionUidOrHostSid: string,
    options?: { readonly host?: string; readonly botId?: string | null },
  ): MarkSessionAnalystPortResult;
  reportAnalysisBatch(params: AnalysisBatchReport):
    | {
        readonly ok: true;
        readonly batch: AnalysisBatchView;
        readonly classificationsSaved: number;
        readonly triageSaved: number;
        readonly proposalsCreated: number;
      }
    | { readonly ok: false; readonly code: string; readonly message: string };
  updateAnalysisBatchProgress(
    batchId: string,
    patch: AnalysisProgressWrite,
  ): AnalysisBatchView | null;
  failAnalysisBatch(
    batchId: string,
    errorMessage: string,
    processedCount?: number,
    phase?: "failed" | "aborted",
  ): AnalysisBatchView | null;
  reapStaleAnalysisBatches(
    activeBatchIds: ReadonlySet<string>,
    staleMs?: number,
    options?: { readonly onlyBackendRunner?: boolean },
  ): number;
  interruptRunningBatchesOnDispose(
    activeBatchIds?: ReadonlySet<string>,
    reason?: string,
  ): number;

  // ── M5: External Executors, 6-Layer Policies, Audits, Budgets & Hot Backup ─
  listExecutors(): readonly ExecutorView[];
  getExecutor(executorId: string): ExecutorView | null;
  upsertExecutor(input: {
    readonly executorId?: string;
    readonly kind: ExecutorKind;
    readonly name: string;
    readonly command: string;
    readonly args?: readonly string[];
    readonly cwdPolicy?: ExecutorCwdPolicy;
    readonly capabilityTier?: ExecutorCapabilityTier;
    readonly enabled?: boolean;
    readonly config?: Record<string, unknown>;
  }): ExecutorView;
  updateExecutorProbe(executorId: string, status: ExecutorProbeStatus, detail: string): ExecutorView | null;
  deleteExecutor(executorId: string): boolean;

  // ── v3.2 Remote Station: Runtime Nodes (`sf_runtime_nodes`) & Station Tasks ─
  listRuntimeNodes(): readonly RuntimeNodeView[];
  getRuntimeNode(nodeId: string): RuntimeNodeView | null;
  /** Inserts a new node (storage assigns `stn_<ULID>` + timestamps); UNIQUE(name) is enforced by SQLite. */
  insertRuntimeNode(input: {
    readonly name: string;
    readonly transport: RuntimeNodeTransport;
    readonly host: string;
    readonly sshUser: string;
    readonly port: number;
    readonly workDir: string;
    readonly nodeExe: string;
    readonly dshEntry: string;
    readonly dshHome: string;
    readonly profile: string;
    readonly enabled: boolean;
  }): RuntimeNodeView;
  updateRuntimeNodeRow(
    nodeId: string,
    patch: {
      readonly name?: string;
      readonly host?: string;
      readonly sshUser?: string;
      readonly port?: number;
      readonly workDir?: string;
      readonly nodeExe?: string;
      readonly dshEntry?: string;
      readonly dshHome?: string;
      readonly profile?: string;
      readonly enabled?: boolean;
      /** Connection-locating fields changed → old probe proof no longer applies. */
      readonly resetProbe?: boolean;
    },
  ): RuntimeNodeView | null;
  recordRuntimeNodeProbe(nodeId: string, update: NormalizedRuntimeNodeProbe): RuntimeNodeView | null;
  /** Narrow cache write: only worker_state_json + updated_at (relay status snapshot). */
  cacheRuntimeNodeWorkerState(nodeId: string, workerState: Record<string, unknown>): RuntimeNodeView | null;
  deleteRuntimeNodeRow(nodeId: string): boolean;
  /** Active project member sessions currently bound to this runtime node. */
  countActiveMembershipsForRuntimeNode(nodeId: string): number;
  /** Tasks in non-terminal statuses (`queued|submitted|accepted|running|completed`) bound to a node. */
  countActiveStationTasksForNode(nodeId: string): number;
  /** Membership runtime location setter — updates ONLY an active membership's runtime_node_id. */
  setMembershipRuntimeNode(membershipId: string, runtimeNodeId: string | null): boolean;
  /** Sync read for the dispatcher hot path: active membership runtime node id, else null. */
  getMembershipRuntimeNode(membershipId: string): string | null;
  createStationTaskRow(input: StationTaskRowInsert): StationTaskView;
  findStationTaskByRoomMembership(roomMessageId: string, membershipId: string): StationTaskView | null;
  getStationTask(taskId: string): StationTaskView | null;
  listStationTasks(opts?: {
    readonly nodeId?: string;
    readonly activeOnly?: boolean;
    readonly limit?: number;
  }): readonly StationTaskView[];
  /** Active = non-terminal OR `replied` with `acked_at IS NULL`; newest first. */
  listActiveStationTasks(): readonly StationTaskView[];
  /** Trusted raw row update; the Engine validates the transition and passes only changed columns. */
  updateStationTaskRow(taskId: string, patch: StationTaskStatePatch): StationTaskView | null;
  /**
   * Atomic reply CAS: `UPDATE ... SET status='replied', reply_message_id = ?, ... WHERE task_id = ?
   * AND reply_message_id IS NULL AND status NOT IN ('replied','failed')`. Null when the CAS loses.
   */
  markStationTaskReplied(
    taskId: string,
    update: {
      readonly replyMessageId: string;
      readonly repliedAt: string;
      readonly completedAt: string;
      readonly resultText: string;
      readonly resultJson: Record<string, unknown>;
      readonly artifacts: readonly StationTaskArtifact[];
      readonly sessionId: string;
    },
  ): StationTaskView | null;

  listPolicies(): readonly PolicyView[];
  createPolicy(input: {
    readonly subjectKind: PolicyView["subjectKind"];
    readonly subjectId: string;
    readonly capability: string;
    readonly scopeKind: PolicyView["scopeKind"];
    readonly scopeId?: string;
    readonly effect: "allow" | "deny";
    readonly constraints?: Record<string, unknown>;
    readonly grantedBy: string;
    readonly expiresAt?: string | null;
    readonly reason?: string;
  }): PolicyView;
  revokePolicy(policyId: string, reason?: string): PolicyView | null;
  listAudits(limit?: number): readonly AuditRowView[];

  createOutboundApproval(params: {
    readonly executorId: string;
    readonly summary: string;
    readonly requestedBy: string;
  }): { readonly approvalId: string; readonly status: string };
  approveOutboundRequest(approvalId: string, actorId: string): boolean;
  isOutboundApprovalVerified(approvalId: string, executorId: string): boolean;

  /** v2.7 C2 (#7) — destructive system intents (`sf_destructive_intents`). */
  createDestructiveIntent(input: {
    readonly action?: "memory.forget";
    readonly subjectId: string;
    readonly reason: string;
    readonly requestedBy: string;
  }):
    | { readonly ok: true; readonly intent: DestructiveIntentView }
    | { readonly ok: false; readonly code: string; readonly message: string };
  decideDestructiveIntent(params: {
    readonly intentId: string;
    readonly decision: "approve" | "reject";
    readonly actorId: string;
    readonly note?: string;
    readonly errorCode?: string;
  }):
    | { readonly ok: true; readonly intent: DestructiveIntentView }
    | { readonly ok: false; readonly code: string; readonly message: string };
  listDestructiveIntents(filter?: {
    readonly phase?: "pending" | "deleted" | "failed";
    readonly limit?: number;
  }): readonly DestructiveIntentView[];
  getDestructiveIntent(intentId: string): DestructiveIntentView | null;

  listBudgets(): readonly AiBudgetView[];
  setBudgetLimit(scope: string, limitUnits: number): AiBudgetView;
  listDeciders(): readonly DeciderView[];
  /** v2.7 B4 — persist one decider routing decision into `sf_decider_calls`. */
  recordDeciderCall(params: {
    readonly decidedKind: "human" | "decider";
    readonly decidedBy: string;
    readonly deciderId?: string | null;
    readonly targetKind: string;
    readonly targetRef: string;
    readonly decision: string;
    readonly basisRef: string;
    readonly evidence?: Record<string, unknown>;
  }): { readonly callId: string };
  upsertDecider(input: {
    readonly deciderId?: string;
    readonly kind: string;
    readonly tierTag: string;
    readonly targetKind: "model" | "impl";
    readonly targetRef: string;
    readonly enabled?: boolean;
  }): DeciderView;
  /**
   * FK-safe decider deletion: refuses while a `running` AI task references it
   * (`DECIDER_IN_USE`), else detaches non-running tasks and deletes the row.
   */
  deleteDecider(deciderId: string): DeciderDeleteResult;

  runOnlineBackup(options?: RunOnlineBackupPortOptions): Promise<TieredBackupManifestPortView>;
  listBackups(): readonly TieredBackupManifestPortView[];

  // ── v2.5 Corpus v3 Read-Only Queries, Governance, Tokens & Adapters ──────
  readonly corpusMissingOnBoot: boolean;
  searchCorpusCascade(params: CorpusCascadeSearchPortParams): CorpusCascadeSearchPortResult;
  searchColdCorpusVolumes(params: CorpusCascadeSearchPortParams): {
    readonly hits: readonly FederatedSearchHit[];
    readonly warnings: readonly string[];
  };
  readCorpusSegmentWithContext(
    segmentId: number,
    volumeId?: string,
    contextRadius?: number,
  ): CorpusSegmentWithContextView | null;
  getCorpusStorageStats(tieringConfig?: CorpusTieringConfig): CorpusStorageStatsView;
  listCorpusVolumesWithDiskCheck(): readonly CorpusVolumeView[];
  checkCorpusFtsIntegrity(): CorpusFtsIntegrityView;
  listCorpusSourceWatermarks(host?: string): readonly CorpusSourceWatermarkPortView[];
  isCorpusSessionTombstoned(host: string, sessionId: string): boolean;
  isAnalystSessionId(sessionIdOrUid: string): boolean;
  getCorpusLatestEventAt(): string | null;
  resolveProjectIdByCwd(cwd: string | null | undefined): string | null;

  recordCorpusAccess(input: {
    readonly actorKind: string;
    readonly actorId: string;
    readonly botId?: string | null;
    readonly sessionUid?: string | null;
    readonly action: CorpusAccessAction;
    readonly targetKind: string;
    readonly targetRef: string;
    readonly privacyTier?: CorpusPrivacyTier;
    readonly decision: "allow" | "deny";
    readonly reason?: string;
  }): CorpusAccessLogView;
  listCorpusAccessLogs(
    limit?: number,
    filter?: {
      readonly actorId?: string;
      readonly botId?: string;
      readonly action?: CorpusAccessAction;
    },
  ): readonly CorpusAccessLogView[];
  createIngestToken(input: {
    readonly name: string;
    readonly botId?: string | null;
    readonly channelKind: CorpusIngestTokenChannelKind;
    readonly allowedHosts?: readonly string[];
    readonly scopes?: readonly string[];
    readonly createdBy: string;
  }): CreatedCorpusIngestToken;
  listIngestTokens(): readonly CorpusIngestTokenView[];
  revokeIngestToken(tokenId: string): CorpusIngestTokenView | null;
  verifyIngestToken(
    plainToken: string,
    options?: { readonly host?: string; readonly requiredScope?: string },
  ):
    | { readonly ok: true; readonly token: CorpusIngestTokenView }
    | { readonly ok: false; readonly code: string; readonly message: string };
  upsertAdapterState(input: {
    readonly adapterId: string;
    readonly displayName: string;
    readonly channelKind: string;
    readonly enabled?: boolean;
    readonly config?: Record<string, unknown>;
    readonly status?: string;
    readonly lastSyncAt?: string | null;
    readonly lastError?: string;
    readonly sessionsTracked?: number;
    readonly segmentsIngested?: number;
  }): CorpusAdapterStateView;
  listAdapterStates(): readonly CorpusAdapterStateView[];

  // ── v2.5 Managed Storage Locations, Relocation & Disk Self-Healing ───────
  getStorageLocations(): StorageLocationsConfig;
  preflightStorageRelocation(kind: ManagedStorageKind, targetPath: string): RelocationPreflightResult;
  startStorageRelocation(params: {
    readonly kind: ManagedStorageKind;
    readonly targetPath: string;
    readonly cleanupSource?: boolean;
    readonly actorId: string;
  }): StartRelocationPortResult;
  getStorageRelocationJob(jobId: string): RelocationJobView | null;
  getActiveStorageRelocationJob(): RelocationJobView | null;
  listStorageRelocationJobs(limit?: number): readonly RelocationJobView[];
  waitForStorageRelocation(jobId?: string): Promise<RelocationJobView | null>;
  reconcileManagedStorage(options?: { readonly force?: boolean }): StorageReconcileReport;
  listMissingVaultDocs(): readonly VaultMissingDocView[];
  restoreMissingVaultDoc(docId: string, actorId: string): RestoreMissingVaultDocPortResult;
  confirmDeleteMissingVaultDoc(
    docId: string,
    reason: string,
    actorId: string,
  ): ConfirmDeleteMissingVaultDocPortResult;
  rebindMissingVaultRoot(
    rootFingerprint: string,
    newRootPath: string,
    actorId: string,
  ): RebindMissingVaultRootPortResult;

  // ── M5 Attention Queue & Downgrade State (`sf_attention`, `sf_attention_states`) ──
  enqueueAttention(input: EnqueueAttentionInput): EnqueueAttentionResult;
  getAttentionItem(attentionId: string): AttentionItemView | null;
  updateAttentionStatus(
    attentionId: string,
    status: AttentionStatus,
    patch?: UpdateAttentionStatusPatch,
  ): { readonly item: AttentionItemView; readonly downgradeLevel: number } | null;
  listAttentionItems(filter?: ListAttentionFilter): readonly AttentionItemView[];
  getAttentionState(
    targetKind: AttentionTargetKind,
    targetId: string,
    topicKey: string,
  ): AttentionStateView | null;

  close(): void;
}
