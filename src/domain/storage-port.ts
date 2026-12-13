/**
 * StoragePort: pure domain-facing storage contract implemented by Layer 1 (`src/storage/`).
 * Keeps `src/domain/` 100% free of `node:sqlite`, `node:fs`, and `@deepseek-ai/*`.
 */
import type { StoredEventRow } from "./events-hashchain.ts";
import type {
  BotDetailView,
  BotWriterView,
  FunctionBriefView,
  FunctionCaseKind,
  FunctionCaseSource,
  FunctionCaseView,
  FunctionDetailView,
  FunctionLevel,
  FunctionPackage,
  FunctionStatus,
  FunctionStepDraft,
} from "./bots-functions.ts";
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

export type { DeleteProjectImpact, DeleteProjectResult, UpdateProjectInput };
import type {
  AiBudgetView,
  AuditRowView,
  BackupManifestView,
  DeciderView,
  ExecutorCapabilityTier,
  ExecutorCwdPolicy,
  ExecutorKind,
  ExecutorProbeStatus,
  ExecutorView,
  PolicyView,
} from "./executors-policy.ts";
import type {
  AnalysisBatchProgressPatch,
  AnalysisBatchView,
  AnalysisOverviewView,
  DecisionProposalView,
  EvolutionInboxView,
  PendingApprovalCardView,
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
  VaultDocDetailView,
  VaultDocSummaryView,
  VaultImportBatchView,
} from "./vault-push.ts";
import type { InjectContextMode, MemoryScopeKind } from "./memory-scope.ts";
import type { TimelineMeasure } from "./timeline.ts";
import type { DbMigrationHealth, OverviewSummary } from "./types.ts";
import type {
  CorpusAccessAction,
  CorpusAccessLogView,
  CorpusChannelKind,
  CorpusIngestMode,
  CorpusIngestTokenChannelKind,
  CorpusIngestTokenView,
  CorpusPrivacyTier,
  CorpusRecordKind,
  CorpusRole,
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
}

export interface PostRoomMessageInput {
  readonly roomId: string;
  readonly sessionUid?: string | null;
  readonly botId?: string | null;
  readonly actor: string;
  readonly kind?: "broadcast" | "handoff" | "status" | "decision";
  readonly body: string;
  readonly refs?: readonly string[];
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
  readonly presetId?: string | null;
  readonly title?: string;
  readonly assignedBy: string;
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

export interface CorpusCascadeSearchPortParams {
  readonly query: string;
  readonly limit?: number;
  readonly excludeAnalyst?: boolean;
  readonly includeSubagents?: boolean;
  readonly host?: string;
  readonly projectId?: string;
  readonly botId?: string;
  readonly privacyTiers?: readonly CorpusPrivacyTier[];
  readonly recordKinds?: readonly CorpusRecordKind[];
}

export interface CorpusCascadeHitView {
  readonly volumeId: string;
  readonly segmentId: number;
  readonly host: string;
  readonly sessionId: string;
  readonly sessionTitle: string | null;
  readonly loc: string;
  readonly part: number;
  readonly pointer: string;
  readonly role: CorpusRole;
  readonly recordKind: CorpusRecordKind;
  readonly occurredAt: string;
  readonly text: string;
  readonly snippet: string;
  readonly chars: number;
  readonly score: number;
  readonly projectId: string | null;
  readonly botId: string | null;
  readonly sessionUid: string | null;
  readonly channelKind: CorpusChannelKind;
  readonly privacyTier: CorpusPrivacyTier;
  readonly origin: string;
  readonly isAnalyst: boolean;
}

export interface CorpusCascadeSearchPortResult {
  readonly query: string;
  readonly hits: readonly CorpusCascadeHitView[];
  readonly warnings: readonly string[];
  readonly volumesSearched: readonly string[];
}

export interface CorpusSegmentDetailView {
  readonly volumeId: string;
  readonly segmentId: number;
  readonly host: string;
  readonly sessionId: string;
  readonly loc: string;
  readonly part: number;
  readonly pointer: string;
  readonly role: CorpusRole;
  readonly recordKind: CorpusRecordKind;
  readonly occurredAt: string;
  readonly text: string;
  readonly chars: number;
  readonly redactedCount: number;
  readonly rawSha256: string;
  readonly storedSha256: string;
  readonly shadowed: boolean;
  readonly speakerId: string | null;
  readonly speakerName: string | null;
  readonly toolName: string | null;
  readonly toolStatus: string | null;
  readonly ingestMode: CorpusIngestMode;
}

export interface CorpusSegmentWithContextView {
  readonly volumeId: string;
  readonly sessionTitle: string | null;
  readonly host: string;
  readonly sessionId: string;
  readonly projectId: string | null;
  readonly botId: string | null;
  readonly privacyTier: CorpusPrivacyTier;
  readonly segment: CorpusSegmentDetailView;
  readonly before: readonly CorpusSegmentDetailView[];
  readonly after: readonly CorpusSegmentDetailView[];
}

export interface CorpusStorageStatsView {
  readonly corpusRoot: string;
  readonly hotDbPath: string;
  readonly hotDbBytes: number;
  readonly hotMaxBytes: number;
  readonly hotUsageRatio: number;
  readonly dialogueSegments: number;
  readonly toolSummarySegments: number;
  readonly reasoningSegments: number;
  readonly totalSessions: number;
  readonly coldVolumes: readonly CorpusVolumeView[];
  readonly missingVolumesCount: number;
  readonly degradedCount: number;
  readonly tombstonesCount: number;
  readonly tieringConfig: CorpusTieringConfig;
}

export interface CorpusFtsIntegrityView {
  readonly ok: boolean;
  readonly expectedDialogueRows: number;
  readonly ftsDocsizeRows: number;
  readonly delta: number;
  readonly detail: string;
}

export interface CorpusSourceWatermarkPortView {
  readonly host: string;
  readonly sessionId: string;
  readonly path: string;
  readonly format: string;
  readonly bytesTotal: number;
  readonly mtimeNs: string;
  readonly eventsSeen: number;
  readonly segmentsKept: number;
  readonly status: string;
  readonly sourceKey: string;
  readonly lastSeqSeen: number | null;
  readonly lastLineSeen: number | null;
  readonly lastStepIdx: number | null;
  readonly revisionToken: string;
  readonly degradedReason: string;
  readonly firstIngestedAt: string;
  readonly lastIngestedAt: string;
}

export interface CorpusAdapterStateView {
  readonly adapterId: string;
  readonly displayName: string;
  readonly channelKind: string;
  readonly enabled: boolean;
  readonly config: Record<string, unknown>;
  readonly status: string;
  readonly lastSyncAt: string | null;
  readonly lastError: string;
  readonly sessionsTracked: number;
  readonly segmentsIngested: number;
  readonly updatedAt: string;
}

export interface MarkSessionAnalystPortResult {
  readonly sessionUid: string;
  readonly host: string;
  readonly sessionId: string;
  readonly created: boolean;
  readonly corpusMirrored: boolean;
}

export interface BackupCorpusVolumeSummaryView {
  readonly volumeId: string;
  readonly fileName: string;
  readonly sha256: string;
  readonly status: string;
}

export interface RunOnlineBackupPortOptions {
  readonly includeCorpus?: boolean;
  readonly corpusDbPath?: string;
  readonly corpusVolumesSummary?: readonly BackupCorpusVolumeSummaryView[];
}

export interface TieredBackupManifestPortView extends BackupManifestView {
  readonly mode?: "fast" | "full";
  readonly includeCorpus?: boolean;
  readonly skippedDatabases?: readonly string[];
  readonly corpusDbPath?: string | null;
  readonly corpusVolumesSummary?: readonly BackupCorpusVolumeSummaryView[];
}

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
  getOverviewCounts(): OverviewSummary;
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
  listBotsBrief(): ReadonlyArray<{ readonly botId: string; readonly name: string; readonly isFlagship: boolean; readonly status: string }>;
  listProjects(): readonly ProjectSummaryView[];
  getProjectDetail(projectKey: string): ProjectDetailView | null;
  createProject(input: CreateProjectInput): ProjectSummaryView;
  updateProject(projectKey: string, patch: UpdateProjectInput): ProjectSummaryView | null;
  deleteProject(projectKey: string): DeleteProjectResult | null;
  bindProjectRoot(projectKey: string, rootPath: string | null): ProjectSummaryView | null;
  listProjectRoots(projectId: string): readonly ProjectRootView[];
  addProjectRoot(params: {
    readonly projectKey: string;
    readonly path: string;
    readonly label?: string;
    readonly streamId?: string | null;
    readonly addedBy: string;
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
  listSessions(filter?: { readonly projectId?: string | null; readonly unassignedOnly?: boolean }): readonly SessionView[];
  listSessionsByBot(botId: string): readonly SessionView[];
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

  // ── M2: BOT x Function Binary Ontology, Writers, Cases & Skills ─────────
  listBots(): readonly BotDetailView[];
  getBotDetail(botId: string): BotDetailView | null;
  createBot(
    input: {
      readonly name: string;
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
      readonly whenText?: string;
      readonly expectedText?: string;
      readonly avoidText?: string;
      readonly promptContent?: string;
      readonly personaRef?: string | null;
    },
    actorId: string,
  ): BotDetailView | null;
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
  mountBotFunction(botId: string, functionId: string, note: string, actorId: string): boolean;
  unmountBotFunction(botId: string, functionId: string, actorId: string): boolean;

  listFunctions(filter?: { readonly status?: FunctionStatus }): readonly FunctionBriefView[];
  getFunctionDetail(functionIdOrSlug: string): FunctionDetailView | null;
  listPublishedFunctionsDetailed(): readonly FunctionDetailView[];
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
  setFunctionStatus(functionId: string, status: FunctionStatus, actorId: string, reason?: string): FunctionDetailView | null;
  recordFunctionOutcome(
    functionId: string,
    success: boolean,
    note: string,
    actor: string,
  ): { readonly detail: FunctionDetailView; readonly circuitBroken: boolean } | null;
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

  searchFederated(params: {
    readonly query: string;
    readonly caller: "human" | "ai";
    readonly includeCorpus?: boolean;
    readonly scopeKind?: string;
    readonly scopeId?: string;
    readonly limit?: number;
    readonly liveSessionHits?: readonly FederatedSearchHit[];
    readonly extraCorpusHits?: readonly FederatedSearchHit[];
    readonly allowOwnerPrivateCorpus?: boolean;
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
  }): DecisionProposalView;
  runPreflightForProposal(proposalId: string): DecisionProposalView | null;
  getProposal(proposalId: string): DecisionProposalView | null;
  getEvolutionInbox(): EvolutionInboxView;
  adoptProposal(params: {
    readonly proposalId: string;
    readonly editedTitle?: string;
    readonly editedBody?: string;
    readonly note?: string;
    readonly actorId: string;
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
  }): {
    readonly taskId: string;
    readonly kind: string;
    readonly scope: string;
    readonly payload: Record<string, unknown>;
    readonly status: "queued" | "running" | "parked" | "done" | "failed" | "expired";
    readonly estimateUnits: number;
    readonly actualUnits: number | null;
    readonly deciderId: string | null;
    readonly targetRef: string | null;
    readonly parkReason: string | null;
    readonly result: Record<string, unknown>;
    readonly createdAt: string;
    readonly updatedAt: string;
  };
  listAiTasks(limit?: number): ReadonlyArray<{
    readonly taskId: string;
    readonly kind: string;
    readonly scope: string;
    readonly payload: Record<string, unknown>;
    readonly status: "queued" | "running" | "parked" | "done" | "failed" | "expired";
    readonly estimateUnits: number;
    readonly actualUnits: number | null;
    readonly deciderId: string | null;
    readonly targetRef: string | null;
    readonly parkReason: string | null;
    readonly result: Record<string, unknown>;
    readonly createdAt: string;
    readonly updatedAt: string;
  }>;
  leaseNextAiTask(options?: { readonly staleLeaseMs?: number }): {
    readonly leased: {
      readonly taskId: string;
      readonly kind: string;
      readonly scope: string;
      readonly payload: Record<string, unknown>;
      readonly status: "queued" | "running" | "parked" | "done" | "failed" | "expired";
      readonly estimateUnits: number;
      readonly actualUnits: number | null;
      readonly deciderId: string | null;
      readonly targetRef: string | null;
      readonly parkReason: string | null;
      readonly result: Record<string, unknown>;
      readonly createdAt: string;
      readonly updatedAt: string;
    } | null;
    readonly parkedTaskId?: string;
    readonly reclaimedExpiredCount?: number;
  };
  completeAiTask(taskId: string, actualUnits: number, result: Record<string, unknown>): void;
  parkAiTask(taskId: string, reasonCode: string, detail: Record<string, unknown>): void;
  recordUnmountFeedbackSignal(botId: string, functionId: string, actorId: string): {
    readonly signalId: string;
    readonly distilledCaseId: string | null;
  };
  listPendingHighRiskApprovals(): readonly PendingApprovalCardView[];
  decideHighRiskApproval(params: {
    readonly approvalId: string;
    readonly decision: "approved" | "rejected";
    readonly actorId: string;
    readonly note?: string;
  }): boolean;
  getAnalysisOverview(): AnalysisOverviewView;
  pullNextAnalysisBatch(params: {
    readonly groupKind: "vault_analysis" | "corpus_triage" | "corpus_distill";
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
  reportAnalysisBatch(params: {
    readonly batchId: string;
    readonly classifications?: ReadonlyArray<{
      readonly docId: string;
      readonly category: string;
      readonly summary?: string;
    }>;
    readonly triageVerdicts?: ReadonlyArray<{
      readonly segmentId: number;
      readonly verdict: "high_value" | "junk" | "skip";
      readonly reason?: string;
      readonly botId?: string | null;
    }>;
    readonly proposals?: ReadonlyArray<{
      readonly scopeId: string;
      readonly kind: "rule" | "lesson" | "procedure" | "preference";
      readonly title: string;
      readonly body: string;
      readonly sourceRefs?: readonly unknown[];
    }>;
    readonly actorId: string;
  }):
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
    patch: AnalysisBatchProgressPatch & {
      readonly managedBy?: "analysis_runner" | "external_bot";
      readonly distilledSegmentIds?: readonly number[];
    },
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

  listBudgets(): readonly AiBudgetView[];
  setBudgetLimit(scope: string, limitUnits: number): AiBudgetView;
  listDeciders(): readonly DeciderView[];
  upsertDecider(input: {
    readonly deciderId?: string;
    readonly kind: string;
    readonly tierTag: string;
    readonly targetKind: "model" | "impl";
    readonly targetRef: string;
    readonly enabled?: boolean;
  }): DeciderView;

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
  reconcileManagedStorage(): StorageReconcileReport;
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
