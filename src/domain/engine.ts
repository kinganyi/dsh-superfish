/**
 * SuperfishEngine — synchronous Layer 2 domain core.
 *
 * Architectural disciplines:
 *  - ZERO imports from `@deepseek-ai/*`, `node:sqlite`, `node:http`, or `react`.
 *  - All writes are synchronous against `StoragePort` and return `DomainResult<T>`
 *    with declarative `effects: Effect[]` processed by Layer 3 (`EffectsOutbox`)
 *    AFTER SQLite transaction commit.
 *  - Four compile-time narrowed `Pick` ports prevent privilege leaks.
 */
import { verifyEventChain } from "./events-hashchain.ts";
import {
  EngineLruCache,
  EngineSingleSlotCache,
  engineCacheKey,
} from "./engine-cache.ts";
import {
  buildAvoidFromDoesNotCover,
  isBotKind,
  isToolCarrier,
  parseFunctionPackage,
  planDynamicDelegation,
  serializeFunctionPackage,
  type BotDetailView,
  type BotWriterView,
  type CreateFunctionRevisionDraftInput,
  type DelegationPlanResult,
  type FunctionBriefView,
  type FunctionCaseKind,
  type FunctionCaseSource,
  type FunctionCaseView,
  type FunctionDetailView,
  type FunctionLevel,
  type FunctionPackage,
  type FunctionRevisionView,
  type FunctionStatus,
  type FunctionStepDraft,
  type MergeFunctionsInput,
  type MergeFunctionsResult,
  type UpdateFunctionRevisionDraftPatch,
} from "./bots-functions.ts";
import type {
  BuildMemoryLinksBatchInput,
  BuildMemoryLinksBatchResult,
  DualBrainGraphParams,
  DualBrainGraphView,
  LinkMemoriesInput,
  MemoryLinkView,
  VaultTagBackfillResult,
  VaultTagStatView,
} from "./cognitive-graph.ts";
import { verifyHashCaliber } from "./hashing.ts";
import { readCorpusTextSafe, redactMemoryFieldsForPersistence } from "./redact.ts";
import { nextId, nowIso } from "./ids.ts";
import { sampleSilentOutcomes, type SilentOutcomeCause } from "./outcome-sampling.ts";
import type { ObservedSummary, UtilityScore } from "./function-scorecard.ts";
import {
  detectScopeOverlaps,
  evaluateWriteScope,
  type WriteScopeCheckResult,
} from "./presence-scope.ts";
import {
  computeLineDiff,
  validateAndNormalizeAnswers,
  type DeleteProjectResult,
  type DiffLine,
  type DocRecordView,
  type PresenceView,
  type ProjectDetailView,
  type ProjectKeyResultView,
  type ProjectPatrolReport,
  type ProjectRootView,
  type ProjectSummaryView,
  type QuestionAnswerItem,
  type QuestionItemSpec,
  type QuestionTicketStatus,
  type QuestionTicketView,
  type RoomMessageDeliveryStatus,
  type RoomMessageView,
  type RoomView,
  type ScopeOverlapWarning,
  type SessionView,
  type StreamView,
  type TimelineLinkView,
  type UpdateProjectInput,
} from "./projects.ts";
import {
  computeHopFromStats,
  MAX_STEERING_HOPS,
  resolveCallerProjectRole,
  type GoalProposalStatus,
  type GoalProposalView,
  type ProjectMemberRole,
  type ProjectMembershipView,
  type RoomSteeringHopStats,
} from "./project-governance.ts";
import type {
  PatrolAssignee,
  PatrolFollowupBatchItem,
  PatrolFollowupBatchResult,
  PatrolFollowupCreateResult,
  PatrolFollowupView,
  PatrolFollowupsView,
  PatrolGoalRef,
  PatrolReminder,
  PatrolRespondResult,
  KeyResultNudgeResult,
} from "./patrol-followups.ts";
import {
  PATROL_URGE_COOLDOWN_MS,
  PATROL_URGE_MAX_PER_WINDOW,
  PATROL_URGE_WINDOW_MS,
  buildPatrolReminders,
  cooldownRemainingMs,
  countUrgesInWindow,
  extractGoalRefId,
  normalizeCloseReason,
  normalizeExplanation,
} from "./patrol-followups.ts";
import {
  normalizeBotName,
  normalizeSessionTitle,
  validateProjectRoleProvisionDraft,
  type NormalizedProjectRoleProvision,
} from "./role-provisioning.ts";
import type {
  HostSessionRetireHook,
  RoleSessionHostRetireOutcome,
  RoleSessionHostRetireStatus,
} from "./role-retirement.ts";
import {
  KR_ACHIEVED_REOPEN_REQUIRED,
  canSubmitKrDelivery,
  krLifecycleAllowsSubmission,
  normalizeDueAt,
  normalizeOpenQuestions,
  parseDeliverableSpec,
  parseStoredDeliverableSpec,
  validateKrDefinitionFields,
  validateLinkTarget,
  type KrDeliverableSpec,
  type KrDeliveryKind,
  type KrDeliveryVerifierPort,
  type KrDeliveryView,
  type KrDefinitionFields,
  type KrLifecycle,
  type KrNudgeCandidateView,
  type KrProposalEdits,
  type KrProposalStatus,
  type KrProposalView,
  type KrVerificationRoot,
} from "./kr-governance.ts";

function mapRoleProvisionError(err: unknown): DomainResult<ProjectMembershipView> {
  const msg = err instanceof Error ? err.message : String(err);
  const codes = [
    "BOT_NOT_FOUND",
    "BOT_RETIRED",
    "STREAM_NOT_FOUND",
    "STREAM_REQUIRED",
    "SESSION_NOT_FOUND",
    "SESSION_BOT_MISMATCH",
    "SESSION_ALREADY_BOUND",
    "ROLE_SLOT_AMBIGUOUS",
    "SESSION_CLOSED",
    "SESSION_ARCHIVED",
    "TOOL_CARRIER_ROLE_FORBIDDEN",
  ];
  for (const code of codes) {
    if (msg.startsWith(code + ":")) {
      return errResult(code, msg.slice(code.length + 1).trim());
    }
  }
  return errResult("ROLE_ASSIGN_FAILED", msg);
}
import type {
  AssignProjectRoleInput,
  AttentionItemView,
  CreateGoalProposalInput,
  CorpusAdapterStateView,
  CorpusCascadeSearchPortParams,
  CorpusCascadeSearchPortResult,
  CorpusFtsIntegrityView,
  CorpusSegmentWithContextView,
  CorpusSourceWatermarkPortView,
  CorpusStorageStatsView,
  CreateProjectInput,
  EnqueueAttentionInput,
  EnqueueAttentionResult,
  ListAttentionFilter,
  MarkSessionAnalystPortResult,
  NativePresetFunctionSeed,
  PersonaWriteRecord,
  PostRoomMessageInput,
  RunOnlineBackupPortOptions,
  StoragePort,
  StorageGenerations,
  TieredBackupManifestPortView,
  UpdateAttentionStatusPatch,
  UpsertSessionInput,
} from "./storage-port.ts";
import {
  DEFAULT_CORPUS_TIERING_CONFIG,
  type CorpusAccessAction,
  type CorpusAccessLogView,
  type CorpusIngestTokenChannelKind,
  type CorpusIngestTokenView,
  type CorpusPrivacyTier,
  type CorpusTieringConfig,
  type CorpusVolumeView,
  type CreatedCorpusIngestToken,
} from "./corpus-v3.ts";
import type {
  ManagedStorageKind,
  RelocationJobView,
  RelocationPreflightResult,
  StorageLocationsConfig,
  StorageReconcileReport,
  VaultMissingDocView,
} from "./storage-location.ts";
import {
  distillEditPreference,
  type AnalysisBatchProgressPatch,
  type AnalysisBatchView,
  type AnalysisGroupKind,
  type AnalysisOverviewView,
  type AdmissionDecisionState,
  type DecisionProposalView,
  type EvolutionInboxView,
  type EvolutionSignalsPageView,
  type AiDelegationView,
  type VaultCategoryVocabularyItem,
} from "./decision-evolution.ts";
import { attachRoomSessionLinks, collectRoomSessionLinkQuery } from "./room-session-links.ts";
import {
  DECIDER_KINDS,
  evaluateSixLayerPolicy,
  isValidDeciderKind,
  validateExecutorCommand,
  type AiBudgetView,
  type AuditRowView,
  type BackupManifestView,
  type DeciderView,
  type DestructiveIntentView,
  type ExecutorProbeStatus,
  type ExecutorView,
  type PolicyView,
  type SixLayerPolicyInput,
  type SixLayerPolicyVerdict,
} from "./executors-policy.ts";
import {
  assertHumanGate as evaluateHumanGate,
  hasPathTraversal,
  NON_HUMAN_ACTOR_ID_RE,
  resolveAttributionEnvelope,
  runAuditedControlTx,
  validateAttributionEnvelope,
  type ActorKind,
  type AttributionEnvelope,
  type AuditedControlEvent,
  type HumanGateDecision,
  type HumanGateParams,
  type HumanGateSpec,
} from "./governance-kernel.ts";
import {
  DEFAULT_EXECUTOR_SEEDS,
  FLAGSHIP_BOT_AVOID,
  FLAGSHIP_BOT_EXPECTED,
  FLAGSHIP_BOT_PROMPT,
  FLAGSHIP_BOT_WHEN,
  FLAGSHIP_PM_FUNCTION_PACKAGE,
} from "./flagship-preset.ts";
import {
  FACTORY_DECIDER_KINDS,
  FACTORY_DECIDER_TARGET,
  FACTORY_GLOBAL_BUDGET_UNITS,
  FACTORY_PRESET_VERSION,
  FACTORY_ROLE_BOTS,
  FACTORY_ROLE_FUNCTIONS,
} from "./factory-preset.ts";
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
  VaultTrashEntryView,
} from "./vault-push.ts";
import { resolveMemoryScope, type MemoryScopeKind } from "./memory-scope.ts";
import { comparablePathKey } from "./path-utils.ts";
import { measureAll, type TimelineTaskInput } from "./timeline.ts";
import {
  canTransitionStationTask,
  isStationRecord,
  isStationTaskStatus,
  normalizeCreateRuntimeNodeInput,
  normalizeRuntimeNodeProbeInput,
  normalizeRuntimeNodeWorkerStateCacheInput,
  normalizeUpdateRuntimeNodePatch,
  STATION_WORKER_STATE_CACHE_MIN_INTERVAL_MS,
  type CompleteStationTaskWithReplyResult,
  type CreateRuntimeNodeInput,
  type CreateStationTaskInput,
  type RecordRuntimeNodeProbeInput,
  type RuntimeNodeWorkerStateCacheInput,
  type RuntimeNodeView,
  type SetMembershipRuntimeNodeResult,
  type StationTaskReplyInput,
  type StationTaskResultMeta,
  type StationTaskStatePatch,
  type StationTaskStatus,
  type StationTaskView,
  type UpdateRuntimeNodePatch,
} from "./runtime-stations.ts";
import {
  errResult,
  okResult,
  type DoctorReport,
  type DomainResult,
  type Effect,
  type OverviewSummary,
} from "./types.ts";

export interface CallAttributionOptions {
  readonly actorKind?: ActorKind;
  readonly humanApprovalVerified?: boolean;
  readonly attribution?: Partial<AttributionEnvelope>;
}

/** P0-09 O6: optional CAS expectations for `setMembershipRuntimeNode`. */
export interface SetMembershipRuntimeNodeOptions extends CallAttributionOptions {
  readonly expectedRuntimeNodeId?: string | null;
  readonly expectedBindingEpoch?: number;
}

/**
 * v2.7 C2 (#4) — `setFunctionStatus` options. `unblockRevisionId` is only meaningful when the
 * Function is currently `blocked` and the caller wants to lift the circuit breaker: the referenced
 * revision must exist AND carry a higher revision number than the live one (see the human gate).
 */
export interface SetFunctionStatusOptions extends CallAttributionOptions {
  readonly unblockRevisionId?: string | null;
}

/** Extracts a machine-readable `code` from storage-layer errors (FunctionAdmissionError etc.). */
function errorCodeOf(err: unknown): string | null {
  if (err !== null && typeof err === "object" && "code" in err) {
    const code = (err as { readonly code?: unknown }).code;
    if (typeof code === "string" && code.trim().length > 0) return code.trim();
  }
  return null;
}

/** Error carrying a storage-layer code so a transaction can roll back and the catch can map it. */
function codedError(code: string, message: string): Error & { readonly code: string } {
  return Object.assign(new Error(message), { code });
}

/** v3.2 Remote Station — attribution envelope helper (actor id absent → system actor). */
function stationAttribution(
  options: CallAttributionOptions | undefined,
  actorId: string | undefined,
  recordedBy: string,
): AttributionEnvelope {
  const clean = typeof actorId === "string" ? actorId.trim() : "";
  const actorKind: ActorKind = options?.actorKind ?? (clean.length > 0 ? "human" : "plugin");
  return resolveAttributionEnvelope({
    actorKind,
    actorId: clean.length > 0 ? clean : "system",
    recordedBy,
    override: options?.attribution,
  });
}

/** v3.2 Remote Station — maps a coded storage/validation error to a DomainResult failure. */
function stationFailure<T>(err: unknown, fallbackCode: string): DomainResult<T> {
  const code = errorCodeOf(err) ?? fallbackCode;
  const message = err instanceof Error ? err.message : String(err);
  return errResult<T>(code, message);
}

function positiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (typeof raw !== "string" || raw.trim().length === 0) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

/** v2.9 flagship preset idempotency: byte/semantic comparison of live Function content vs package. */
function flagshipPresetEquivalent(fn: FunctionDetailView, pkg: FunctionPackage): boolean {
  if (fn.slug !== pkg.slug || fn.name !== pkg.name || fn.summary !== pkg.summary || fn.level !== pkg.level) return false;
  if (fn.body.trimEnd() !== pkg.body.trimEnd()) return false;
  const fnSig = JSON.stringify({
    covers: fn.covers.map((s) => s.trim()),
    doesNotCover: fn.doesNotCover.map((s) => s.trim()),
    steps: [...fn.steps]
      .map((s) => ({
        ordinal: s.ordinal,
        title: s.title,
        instruction: s.instruction,
        acceptance: s.acceptance,
        evidenceRequired: s.evidenceRequired,
      }))
      .sort((a, b) => a.ordinal - b.ordinal),
  });
  const pkgSig = JSON.stringify({
    covers: pkg.covers.map((s) => s.trim()),
    doesNotCover: pkg.doesNotCover.map((s) => s.trim()),
    steps: [...pkg.steps]
      .map((s, i) => ({
        ordinal: s.ordinal ?? i + 1,
        title: s.title.trim(),
        instruction: s.instruction.trim(),
        acceptance: s.acceptance.trim(),
        evidenceRequired: s.evidenceRequired !== false,
      }))
      .sort((a, b) => (a.ordinal ?? 0) - (b.ordinal ?? 0)),
  });
  return fnSig === pkgSig;
}
const MAX_ACTIVE_FILES = 100;

/**
 * Soft TTL for the managed-storage reconcile snapshot (v2.6). The underlying scan performs up to
 * 1,000 synchronous NTFS `existsSync()` probes; a 60 s window keeps repeated memory-page entries at
 * <0.1 ms while any real mutation still invalidates the slot through the generation key.
 */
const RECONCILE_SOFT_TTL_MS = 60_000;

/**
 * Settings-KV key for the first-run background-AI privacy gate. `applyFactoryPresetOnFirstRun()`
 * writes a pre-lock `{ pending: true, createdAt, initializing: true }` row here OUTSIDE the seed
 * transaction when a truly fresh library is confirmed, then rewrites `{ pending: true, createdAt }`
 * in the same control-DB transaction as the factory seed. A rolled-back seed leaves the pre-lock
 * row pending (background stays closed) until a retry applies and the user explicitly releases it.
 * It is a standalone row and is never merged into the `factory_preset_v1` marker. Read / release through
 * `src/app/onboarding/first-run-gate` (`readFirstRunGatePending` / `allowFirstRunBackground`).
 */
export const FIRST_RUN_GATE_SETTING_KEY = "first_run_gate_v1";

/** v3.1 owner-only BOT rename result (version untouched; no `bot.version_updated` event). */
export interface BotRenameOutcome {
  readonly bot: BotDetailView;
  readonly previousName: string;
  readonly changed: boolean;
}

/**
 * Human gate input for `SuperfishEngine.replaceNativePreset`: the destructive "clear every old
 * partner/function preset and replace with the shipped native 10" transaction only runs when the
 * caller passes `confirmed: true` literally. Any other value (missing / false / string) is rejected
 * with zero writes.
 */
export interface NativePresetReplacementInput {
  readonly confirmed: boolean;
  readonly reason?: string;
  /**
   * Explicit opt-in (default `false`): physically remove every non-target function that is not
   * listed in `preserveUnmountedFunctionIds` inside the same replacement transaction. When
   * omitted/false the legacy behavior is untouched: every non-target business function stays in
   * the library (0 active mounts) and only the three legacy `fn-*` role seeds are deprecated.
   */
  readonly removeNonTargetFunctions?: boolean;
  /**
   * `function_id` whitelist kept in the library (row / revisions / steps / status untouched) with
   * ZERO active mounts when `removeNonTargetFunctions === true`. Requires the remove flag; every
   * id must exist and must not be one of the ten target functions — validated before any write.
   */
  readonly preserveUnmountedFunctionIds?: readonly string[];
}

export interface NativePresetReplacementResult {
  readonly mode: "native-replacement";
  readonly alreadyReplaced: boolean;
  readonly changed: boolean;
  readonly replacedAt: string;
  readonly activeBots: number;
  readonly activeMounts: number;
  readonly flagshipBotId: string;
  readonly flagshipAvoidFrozen: boolean;
  readonly defaultBotId: string;
  readonly roleBotIds: Readonly<Record<string, string>>;
  readonly reusedBotIds: readonly string[];
  readonly createdBotIds: readonly string[];
  readonly reactivatedBotIds: readonly string[];
  readonly renamedBotIds: readonly string[];
  readonly versionUpdatedBotIds: readonly string[];
  readonly avoidFrozenBotIds: readonly string[];
  readonly retiredBotIds: readonly string[];
  /** BOTs that were ALREADY retired before this run but still had residual active seats/streams. */
  readonly preexistingRetiredBotIds: readonly string[];
  readonly preexistingRetiredMembershipsDeactivated: number;
  readonly preexistingRetiredStreamLeaderHandovers: number;
  readonly unmountedMounts: number;
  readonly mountedFunctions: number;
  readonly membershipsDeactivated: number;
  readonly pmHandovers: ReadonlyArray<{
    readonly projectKey: string;
    readonly projectId: string;
    readonly fromBotId: string;
    readonly toBotId: string;
  }>;
  readonly streamLeaderHandovers: ReadonlyArray<{
    readonly projectKey: string;
    readonly projectId: string;
    readonly streamId: string;
    readonly streamName: string;
    readonly fromBotId: string;
    readonly toBotId: string;
  }>;
  readonly functions: ReadonlyArray<{
    readonly slug: string;
    readonly functionId: string;
    readonly name: string;
    readonly status: FunctionStatus;
    readonly action: "created" | "replaced" | "unchanged";
    readonly revisionId: string | null;
    readonly revision: number;
    readonly stepCount: number;
  }>;
  readonly functionsPublished: number;
  readonly functionsUnpublished: number;
  readonly publishedFunctionSlugs: readonly string[];
  readonly unpublishedFunctionSlugs: readonly string[];
  readonly preservedBusinessFunctions: ReadonlyArray<{
    readonly slug: string;
    readonly name: string;
    readonly status: FunctionStatus;
  }>;
  readonly preservedBusinessFunctionSlugs: readonly string[];
  readonly deprecatedLegacyFunctions: ReadonlyArray<{
    readonly slug: string;
    readonly name: string;
    readonly status: FunctionStatus;
  }>;
  readonly deprecatedLegacyFunctionSlugs: readonly string[];
  /** True only when the explicit `removeNonTargetFunctions: true` mode ran (default false). */
  readonly removeNonTargetFunctions: boolean;
  /** Normalized whitelist ids kept unmounted in remove mode (empty in default mode). */
  readonly preservedUnmountedFunctionIds: readonly string[];
  /** `function_id`s physically deleted in remove mode (empty in default mode). */
  readonly removedNonTargetFunctionIds: readonly string[];
  /** Identity snapshot of every non-target function physically deleted in remove mode. */
  readonly removedNonTargetFunctions: ReadonlyArray<{
    readonly functionId: string;
    readonly slug: string;
    readonly name: string;
    readonly status: FunctionStatus;
  }>;
  readonly traceId: string;
  readonly eventId: string;
}

const KR_OWNER_EDIT_KEYS: ReadonlySet<string> = new Set([
  "title",
  "deliverable",
  "visibleOutcome",
  "acceptance",
  "requiredKinds",
  "deliverableSpec",
  "streamId",
  "ownerBotId",
  "dueAt",
]);
const KR_FORBIDDEN_EDIT_KEYS: ReadonlySet<string> = new Set([
  "status",
  "progressPct",
  "progress_pct",
  "lifecycle",
  "achieved",
  "achievedBy",
  "achievedAt",
  "achieved_by",
  "achieved_at",
  "version",
  "approvedBy",
  "approvedAt",
  "approved_by",
  "approved_at",
  "krId",
  "projectId",
]);

/** Owner edits may only touch definition fields — never status / progress / lifecycle / achieved. */
function normalizeKrOwnerEdits(raw: unknown):
  | { readonly ok: true; readonly edits: KrProposalEdits | null }
  | { readonly ok: false; readonly code: string; readonly message: string } {
  if (raw === undefined || raw === null) return { ok: true, edits: null };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, code: "INVALID_KR_EDIT", message: "edits 必须是对象，仅包含 KR 定义字段" };
  }
  const obj = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  let count = 0;
  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined) continue;
    if (KR_FORBIDDEN_EDIT_KEYS.has(key)) {
      return {
        ok: false,
        code: "FIELD_NOT_ALLOWED",
        message: `字段 ${key} 不可由你定义编辑写入：达成状态仅由你验收交付产生（achieved），进度百分比/旧状态已冻结只读`,
      };
    }
    if (!KR_OWNER_EDIT_KEYS.has(key)) continue;
    if (["title", "deliverable", "visibleOutcome", "acceptance"].includes(key)) {
      if (typeof value !== "string") {
        return { ok: false, code: "INVALID_KR_PROPOSAL", message: `${key} 必须是字符串` };
      }
      out[key] = value;
      count += 1;
      continue;
    }
    if (key === "streamId" || key === "ownerBotId" || key === "dueAt") {
      if (value !== null && typeof value !== "string") {
        return { ok: false, code: "INVALID_KR_PROPOSAL", message: `${key} 必须是字符串或 null` };
      }
      out[key] = key === "dueAt" ? value : (typeof value === "string" ? (value.trim() || null) : value);
      count += 1;
      continue;
    }
    // requiredKinds / deliverableSpec validated by parseDeliverableSpec
    out[key] = value;
    count += 1;
  }
  return { ok: true, edits: count > 0 ? (out as KrProposalEdits) : null };
}

function krResultFromError<T>(err: unknown, fallbackCode: string): DomainResult<T> {
  const code = errorCodeOf(err) ?? fallbackCode;
  let message = err instanceof Error ? err.message : String(err);
  if (message.startsWith(`${code}: `)) message = message.slice(code.length + 2);
  return errResult<T>(code, message);
}

export class SuperfishEngine {
  private readonly storage: StoragePort;
  private readonly krDeliveryVerifier: KrDeliveryVerifierPort | null;
  /** v3.1 P1-1: optional host archive bridge wired to DSH `workspaceRegistry.archiveSession`. */
  private readonly retireHostSession: HostSessionRetireHook | null;
  /** In-flight host-archive promises keyed by `${host}:${hostSessionId}`. */
  private readonly hostRetireTasks = new Map<string, Promise<RoleSessionHostRetireOutcome>>();
  /** Last (or pending) host-archive outcome for each retired role session, keyed by host id. */
  private readonly hostRetireOutcomes = new Map<string, RoleSessionHostRetireOutcome>();

  /**
   * v2.7 B1 — proposal ids already announced to the human (ready card or attention fallback).
   * The analysis runner reports proposals in several `updateAnalysisBatchProgress` ticks, so the
   * ready scan must be idempotent inside one host lifetime; the set is best-effort (bounded, cleared
   * if it ever grows unreasonably) and never affects persisted truth.
   */
  private readonly announcedReadyProposals = new Set<string>();

  // ── v2.6 strongly-consistent read caches (generation-keyed, bounded) ─────────────────────
  // Every key embeds the physical write generation(s) the value depends on; a committed write
  // bumps its generation through the storage mutation-tracking proxy, so a stale entry simply
  // becomes unreachable. NOTHING here holds random values, side effects, or writes.
  private readonly healthCache = new EngineSingleSlotCache<
    string,
    {
      readonly ok: boolean;
      readonly edition: string;
      readonly databases: ReturnType<StoragePort["getMigrationHealth"]>;
    }
  >();
  private readonly overviewCache = new EngineSingleSlotCache<string, OverviewSummary>();
  private readonly botsBriefCache = new EngineSingleSlotCache<
    string,
    ReturnType<StoragePort["listBotsBrief"]>
  >();
  private readonly botsCache = new EngineSingleSlotCache<string, readonly BotDetailView[]>();
  private readonly projectsCache = new EngineSingleSlotCache<string, readonly ProjectSummaryView[]>();
  private readonly projectDetailCache = new EngineLruCache<string, ProjectDetailView>(16);
  private readonly functionsCache = new EngineLruCache<string, readonly FunctionBriefView[]>(16);
  private readonly vaultDocsCache = new EngineLruCache<string, readonly VaultDocSummaryView[]>(16);
  private readonly vaultTagsCache = new EngineLruCache<string, readonly VaultTagStatView[]>(16);
  private readonly memoriesCache = new EngineLruCache<string, readonly MemoryEntryView[]>(16);
  private readonly dualBrainGraphCache = new EngineLruCache<string, DualBrainGraphView>(16);
  private readonly analysisOverviewCache = new EngineSingleSlotCache<string, AnalysisOverviewView>();
  private readonly evolutionInboxCache = new EngineSingleSlotCache<string, EvolutionInboxView>();
  private readonly corpusStatsCache = new EngineLruCache<string, CorpusStorageStatsView>(8);
  private readonly reconcileCache = new EngineSingleSlotCache<
    string,
    { readonly report: StorageReconcileReport; readonly computedAtMs: number }
  >();

  constructor(
    storage: StoragePort,
    options?: {
      readonly krDeliveryVerifier?: KrDeliveryVerifierPort | null;
      readonly retireHostSession?: HostSessionRetireHook | null;
    },
  ) {
    this.storage = storage;
    this.krDeliveryVerifier = options?.krDeliveryVerifier ?? null;
    this.retireHostSession = options?.retireHostSession ?? null;
  }

  /**
   * Cache-key generation scope. Never throws: if the storage cannot report generations we return a
   * unique key, which degrades to a cache miss (correctness over speed — never a stale hit).
   */
  private cacheGenerationScope(
    scope: "control" | "memory" | "corpus" | "control+memory" | "control+corpus" | "memory+corpus" | "all",
  ): string {
    try {
      const g = this.storage.getGenerations();
      switch (scope) {
        case "control":
          return engineCacheKey(g.controlGen);
        case "memory":
          return engineCacheKey(g.memoryGen);
        case "corpus":
          return engineCacheKey(g.corpusGen);
        case "control+memory":
          return engineCacheKey(g.controlGen, g.memoryGen);
        case "control+corpus":
          return engineCacheKey(g.controlGen, g.corpusGen);
        case "memory+corpus":
          return engineCacheKey(g.memoryGen, g.corpusGen);
        default:
          return engineCacheKey(g.controlGen, g.memoryGen, g.corpusGen);
      }
    } catch {
      return `uncacheable:${String(Date.now())}`;
    }
  }

  /** v2.6: current storage write generations (for Host-side routing caches such as role context). */
  getStorageGenerations(): StorageGenerations {
    try {
      return this.storage.getGenerations();
    } catch {
      return { controlGen: 0, memoryGen: 0, corpusGen: 0 };
    }
  }

  /**
   * v2.6: explicit cross-thread corpus mutation push (fed by `corpus-worker`'s `corpusWriteSeq`).
   * Bumping the corpus generation immediately invalidates every corpus-dependent cached view
   * without waiting for the `PRAGMA data_version` fallback probe.
   */
  notifyCorpusMutated(writeSeq?: number): void {
    try {
      this.storage.bumpCorpusGen(writeSeq);
    } catch {
      // Never let a cache-invalidation hint break the caller's write path.
    }
  }

  /** v2.6: analyst session id/uid set (0.0001 ms lookup) for backfill recursion guards. */
  getAnalystSessionKeySet(): ReadonlySet<string> {
    return this.storage.getAnalystSessionKeySet();
  }

  /** v2.6: tombstoned `host\0session_id` key set for backfill skip checks. */
  getTombstoneKeySet(): ReadonlySet<string> {
    return this.storage.getTombstoneKeySet();
  }

  // ── M0: Core Health, Overview, Doctor, Settings ──────────────────────────

  getOverview(): DomainResult<OverviewSummary> {
    try {
      const key = this.cacheGenerationScope("control+memory");
      const cached = this.overviewCache.get(key);
      if (cached) return okResult(cached);
      const fresh = this.storage.getOverviewCounts();
      this.overviewCache.set(key, fresh);
      return okResult(fresh);
    } catch (err) {
      return errResult("OVERVIEW_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  getHealth(): DomainResult<{
    readonly ok: boolean;
    readonly edition: string;
    readonly dataDir: string;
    readonly checkedAt: string;
    readonly databases: ReturnType<StoragePort["getMigrationHealth"]>;
  }> {
    try {
      const key = this.cacheGenerationScope("all");
      let cached = this.healthCache.get(key);
      if (!cached) {
        const databases = this.storage.getMigrationHealth();
        cached = this.healthCache.set(key, {
          ok: databases.control.ok && databases.memory.ok && databases.corpus.ok,
          edition: this.storage.getSchemaEdition() || "v2.5-unified",
          databases,
        });
      }
      return okResult({
        ok: cached.ok,
        edition: cached.edition,
        dataDir: this.storage.dataDir,
        checkedAt: nowIso(),
        databases: cached.databases,
      });
    } catch (err) {
      return errResult("HEALTH_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  private runCorpusFtsIntegrityCheck(
    options?: { readonly quick?: boolean },
  ): CorpusFtsIntegrityView {
    if (options?.quick) {
      const withCorpusV3 = this.storage as StoragePort & {
        readonly corpusV3?: {
          readonly checkFtsIntegrity?: (opts?: { readonly quick?: boolean }) => CorpusFtsIntegrityView;
        };
      };
      if (typeof withCorpusV3.corpusV3?.checkFtsIntegrity === "function") {
        return withCorpusV3.corpusV3.checkFtsIntegrity({ quick: true });
      }
    }
    return this.storage.checkCorpusFtsIntegrity();
  }

  runDoctor(
    options: { readonly verifyEventChain?: boolean; readonly fast?: boolean } = {},
  ): DomainResult<DoctorReport> {
    try {
      const databases = this.storage.getMigrationHealth();
      const vectors = this.storage.getMemoryHashVectors();
      const caliber = verifyHashCaliber(vectors.contentVector, vectors.bodyVector);
      const shouldVerifyChain = options.verifyEventChain ?? true;
      const fastMode = options.fast === true && !shouldVerifyChain;
      const chain = shouldVerifyChain
        ? verifyEventChain(this.storage.iterateAllEvents())
        : {
            ok: true,
            total: this.storage.getOverviewCounts().counts.events,
            verified: 0,
            headSeq: 0,
            headHash: "",
            firstBrokenSeq: null,
            reason: "skipped_by_option",
          };
      const notes: string[] = [];
      if (!caliber.ok) notes.push("mem_meta hash caliber self-verification failed");
      if (!chain.ok) notes.push(`sf_events hash chain broken at seq=${String(chain.firstBrokenSeq)}`);

      // 1. Corpus FTS5 external-content integrity check (genuine corruption affects `ok`)
      let corpusFtsOk = true;
      try {
        const fts = this.runCorpusFtsIntegrityCheck({ quick: fastMode });
        if (!fts.ok) {
          corpusFtsOk = false;
          notes.push(`corpusFtsIntegrity: ${fts.detail}`);
        } else {
          notes.push(`corpusFtsIntegrity: ok (${fts.detail})`);
        }
      } catch (err) {
        corpusFtsOk = false;
        notes.push(`corpusFtsIntegrity: failed (${err instanceof Error ? err.message : String(err)})`);
      }

      // 2. Corpus degraded records count (advisory only — never flips `ok`)
      try {
        let degradedCount: number;
        if (fastMode) {
          const withCorpusV3 = this.storage as StoragePort & {
            readonly corpusV3?: { readonly getDegradedCount?: () => number };
          };
          degradedCount =
            typeof withCorpusV3.corpusV3?.getDegradedCount === "function"
              ? withCorpusV3.corpusV3.getDegradedCount()
              : this.storage.getCorpusStorageStats(this.readEffectiveTieringConfig()).degradedCount;
        } else {
          degradedCount = this.storage.getCorpusStorageStats(
            this.readEffectiveTieringConfig(),
          ).degradedCount;
        }
        if (degradedCount > 0) {
          notes.push(`corpusDegradedCount=${String(degradedCount)}（存在降级/截断语料记录，详见 corpus_degraded）`);
        }
      } catch (err) {
        notes.push(`corpusDegradedCount: unavailable (${err instanceof Error ? err.message : String(err)})`);
      }

      // 3. Managed storage disk reconciliation summary (advisory only — missing optional cold volumes never flip `ok`)
      try {
        if (this.storage.corpusMissingOnBoot) {
          notes.push("storageReconcile: corpusMissingOnBoot=true（启动时目标目录缺失 corpus.sqlite，已降级初始化）");
        }
        if (fastMode) {
          notes.push("storageReconcile: deferred (quick_doctor)");
        } else {
          const rec = this.storage.reconcileManagedStorage();
          if (
            !rec.corpusHotPresent
            || !rec.vaultRootPresent
            || rec.vaultMissingDocsCount > 0
            || rec.corpusMissingVolumesCount > 0
            || rec.corpusDeletedSourcesCount > 0
          ) {
            notes.push(
              `storageReconcile: corpusHotPresent=${String(rec.corpusHotPresent)}, vaultRootPresent=${String(rec.vaultRootPresent)}, vaultMissingDocs=${String(rec.vaultMissingDocsCount)}, corpusMissingVolumes=${String(rec.corpusMissingVolumesCount)}, corpusDeletedSources=${String(rec.corpusDeletedSourcesCount)}`,
            );
          } else {
            notes.push("storageReconcile: ok（托管语料库与知识库盘面一致）");
          }
        }
      } catch (err) {
        notes.push(`storageReconcile: unavailable (${err instanceof Error ? err.message : String(err)})`);
      }

      // 4. Corpus freshness summary (advisory only)
      try {
        const latestAt = this.storage.getCorpusLatestEventAt();
        if (latestAt) {
          const ageHours = Math.max(0, Math.round((Date.now() - Date.parse(latestAt)) / 3_600_000));
          notes.push(`corpusFreshness: latestEventAt=${latestAt} (ageHours=${String(Number.isFinite(ageHours) ? ageHours : 0)})`);
        } else {
          notes.push("corpusFreshness: empty（暂无已采集语料事件）");
        }
      } catch (err) {
        notes.push(`corpusFreshness: unavailable (${err instanceof Error ? err.message : String(err)})`);
      }

      const ok =
        databases.control.ok
        && databases.memory.ok
        && databases.corpus.ok
        && caliber.ok
        && chain.ok
        && corpusFtsOk;

      return okResult({
        ok,
        checkedAt: nowIso(),
        databases,
        hashCaliber: {
          ok: caliber.ok,
          contentVectorOk: caliber.computedContentVector === caliber.expectedContentVector,
          bodyVectorOk: caliber.computedBodyVector === caliber.expectedBodyVector,
        },
        eventChain: {
          ok: chain.ok,
          total: chain.total,
          verified: chain.verified,
          headSeq: chain.headSeq,
          firstBrokenSeq: chain.firstBrokenSeq,
          reason: chain.reason,
        },
        etlReceiptPresent: this.storage.hasEtlReceipt(),
        notes,
      });
    } catch (err) {
      return errResult("DOCTOR_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  getSetting(key: string): DomainResult<Record<string, unknown> | null> {
    if (!key || !/^[a-zA-Z0-9._-]{1,64}$/.test(key)) {
      return errResult("INVALID_SETTING_KEY", "Setting key must match /^[a-zA-Z0-9._-]{1,64}$/");
    }
    try {
      return okResult(this.storage.getSetting(key));
    } catch (err) {
      return errResult("SETTING_READ_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  updateSettings(
    key: string,
    value: Record<string, unknown>,
    actorId: string,
    options?: CallAttributionOptions,
  ): DomainResult<{ readonly key: string; readonly updatedAt: string }> {
    if (!key || !/^[a-zA-Z0-9._-]{1,64}$/.test(key)) {
      return errResult("INVALID_SETTING_KEY", "Setting key must match /^[a-zA-Z0-9._-]{1,64}$/");
    }
    if (!actorId || actorId.trim().length === 0) {
      return errResult("ACTOR_REQUIRED", "Explicit actor identity is required");
    }
    const attr = resolveAttributionEnvelope({
      actorKind: options?.actorKind ?? "human",
      actorId,
      recordedBy: "panel:settings",
      override: options?.attribution,
    });
    const attrCheck = validateAttributionEnvelope(attr);
    if (!attrCheck.ok) {
      return errResult("INVALID_ATTRIBUTION", attrCheck.reason ?? "四格归属留痕校验失败");
    }
    try {
      runAuditedControlTx(
        this.storage,
        {
          attr,
          audit: () => ({
            action: "settings.update",
            targetKind: "setting",
            targetId: key,
            reason: "panel_owner_update",
          }),
          event: () => ({
            type: "settings.updated",
            subject: { kind: "setting", id: key },
            payload: { key },
            refs: [{ kind: "setting", id: key }],
          }),
        },
        () => {
          this.storage.setSetting(key, value, attr.actorId);
          return true;
        },
      );
      return okResult(
        { key, updatedAt: nowIso() },
        [{ kind: "refresh_panel", scope: "settings" }],
      );
    } catch (err) {
      return errResult("SETTINGS_UPDATE_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  // ── M1: Projects, Goals, Streams, Sessions, Presence, Timelines, Rooms ──

  listBotsBrief(): DomainResult<ReturnType<StoragePort["listBotsBrief"]>> {
    try {
      const key = this.cacheGenerationScope("control");
      const cached = this.botsBriefCache.get(key);
      if (cached) return okResult(cached);
      return okResult(this.botsBriefCache.set(key, this.storage.listBotsBrief()));
    } catch (err) {
      return errResult("BOT_LIST_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  listProjects(): DomainResult<readonly ProjectSummaryView[]> {
    try {
      const key = this.cacheGenerationScope("control");
      const cached = this.projectsCache.get(key);
      if (cached) return okResult(cached);
      return okResult(this.projectsCache.set(key, this.storage.listProjects()));
    } catch (err) {
      return errResult("PROJECT_LIST_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  getProjectDetail(projectKey: string): DomainResult<ProjectDetailView> {
    if (!projectKey || projectKey.trim().length === 0) {
      return errResult("INVALID_PROJECT_KEY", "Project key is required");
    }
    try {
      const cleanKey = projectKey.trim();
      const cacheKey = engineCacheKey(this.cacheGenerationScope("control"), cleanKey);
      const cached = this.projectDetailCache.get(cacheKey);
      if (cached) return okResult(cached);
      const detail = this.storage.getProjectDetail(cleanKey);
      if (!detail) return errResult("PROJECT_NOT_FOUND", `Project not found: ${projectKey}`);
      return okResult(this.projectDetailCache.set(cacheKey, detail));
    } catch (err) {
      return errResult("PROJECT_DETAIL_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  createProject(
    input: CreateProjectInput,
    actorId: string,
    options?: CallAttributionOptions,
  ): DomainResult<ProjectSummaryView> {
    if (input.key !== undefined && input.key.trim().length > 0 && !/^[a-z0-9][a-z0-9_-]{1,63}$/.test(input.key.trim())) {
      return errResult("INVALID_PROJECT_KEY", "项目标识须为小写字母、数字或短横线（2-64 位）");
    }
    if (!input.name || input.name.trim().length === 0) {
      return errResult("INVALID_PROJECT_NAME", "项目名称不能为空");
    }
    // v3.1 — no entry may mint an active PM membership without a native session. Creating a
    // project together with a default PM must go through `SteeringDispatcher.provisionProject`
    // (three-factor validation + spawn + commit + rollback of the whole project on failure).
    if (typeof input.defaultBotId === "string" && input.defaultBotId.trim().length > 0) {
      return errResult(
        "PROVISION_REQUIRED",
        "新建项目并任命默认项目经理必须同时提供 Bot、会话名与角色，并经统一 provisioning 拉起原生会话后写入（请使用项目创建编排入口）",
      );
    }
    const attr = resolveAttributionEnvelope({
      actorKind: options?.actorKind ?? "human",
      actorId,
      recordedBy: "panel:projects",
      override: options?.attribution,
    });
    const attrCheck = validateAttributionEnvelope(attr);
    if (!attrCheck.ok) return errResult("INVALID_ATTRIBUTION", attrCheck.reason ?? "四格归属留痕校验失败");
    try {
      const created = this.storage.runControlTx(() => {
        const proj = this.storage.createProject({ ...input, defaultBotId: null });
        const traceId = nextId("trace");
        const evt = this.storage.appendEvent({
          type: "project.created",
          actor: { kind: attr.actorKind, id: attr.actorId },
          subject: { kind: "project", id: proj.projectId },
          payload: { key: proj.key, name: proj.name, type: proj.type, rootPath: proj.rootPath },
          refs: [{ kind: "project", id: proj.projectId }],
          traceId,
        });
        this.storage.appendAudit({
          actorKind: attr.actorKind,
          actorId: attr.actorId,
          action: "project.create",
          targetKind: "project",
          targetId: proj.projectId,
          decision: "allow",
          reason: "owner_action",
          traceId,
          eventId: evt.eventId,
          onBehalfOf: attr.onBehalfOf,
          recordedBy: attr.recordedBy,
          delegationRef: attr.delegationRef,
        });
        return proj;
      });
      return okResult(created, [{ kind: "refresh_panel", scope: "projects" }]);
    } catch (err) {
      return errResult("PROJECT_CREATE_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /** Panel / Owner Gate ONLY (NOT exposed on `EngineForTools`). */
  updateProject(
    projectKey: string,
    patch: UpdateProjectInput,
    actorId: string,
    options?: CallAttributionOptions,
  ): DomainResult<ProjectSummaryView> {
    if (!projectKey || projectKey.trim().length === 0) {
      return errResult("INVALID_PROJECT_KEY", "项目标识不能为空");
    }
    if (patch.name !== undefined && patch.name.trim().length === 0) {
      return errResult("INVALID_PROJECT_NAME", "项目名称不能为空");
    }
    if (patch.type !== undefined && !["code", "content", "ops", "mixed"].includes(patch.type)) {
      return errResult("INVALID_PROJECT_TYPE", `不支持的项目类型：${String(patch.type)}`);
    }
    if (
      patch.contentKind !== undefined
      && patch.contentKind !== null
      && patch.contentKind !== "video"
      && patch.contentKind !== "article"
    ) {
      return errResult("INVALID_CONTENT_KIND", `不支持的内容子类型：${String(patch.contentKind)}`);
    }
    if (patch.status !== undefined && !["active", "paused", "archived"].includes(patch.status)) {
      return errResult("INVALID_PROJECT_STATUS", `不支持的项目状态：${String(patch.status)}`);
    }
    const attr = resolveAttributionEnvelope({
      actorKind: options?.actorKind ?? "human",
      actorId,
      recordedBy: "panel:projects",
      override: options?.attribution,
    });
    const attrCheck = validateAttributionEnvelope(attr);
    if (!attrCheck.ok) {
      return errResult("INVALID_ATTRIBUTION", attrCheck.reason ?? "四格归属留痕校验失败");
    }
    try {
      const updated = this.storage.runControlTx(() => {
        const prevDetail = this.storage.getProjectDetail(projectKey.trim());
        if (!prevDetail) return null;
        const prevStatus = prevDetail.project.status;
        const proj = this.storage.updateProject(projectKey.trim(), patch);
        if (!proj) return null;
        const eventType =
          prevStatus !== "archived" && proj.status === "archived"
            ? "project.archived"
            : prevStatus === "archived" && proj.status !== "archived"
              ? "project.restored"
              : "project.updated";
        const traceId = nextId("trace");
        const evt = this.storage.appendEvent({
          type: eventType,
          actor: { kind: attr.actorKind, id: attr.actorId },
          subject: { kind: "project", id: proj.projectId },
          payload: {
            key: proj.key,
            name: proj.name,
            type: proj.type,
            contentKind: proj.contentKind,
            previousStatus: prevStatus,
            status: proj.status,
          },
          refs: [{ kind: "project", id: proj.projectId }],
          traceId,
        });
        this.storage.appendAudit({
          actorKind: attr.actorKind,
          actorId: attr.actorId,
          action: eventType,
          targetKind: "project",
          targetId: proj.projectId,
          decision: "allow",
          reason:
            eventType === "project.archived"
              ? "owner_archived_project"
              : eventType === "project.restored"
                ? "owner_restored_project"
                : "owner_updated_project",
          traceId,
          eventId: evt.eventId,
          onBehalfOf: attr.onBehalfOf,
          recordedBy: attr.recordedBy,
          delegationRef: attr.delegationRef,
        });
        return proj;
      });
      if (!updated) return errResult("PROJECT_NOT_FOUND", `未找到项目：${projectKey}`);
      return okResult(updated, [{ kind: "refresh_panel", scope: "projects" }]);
    } catch (err) {
      return errResult("PROJECT_UPDATE_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /** Human Gate ONLY (NOT exposed on `EngineForTools`). Permanently deletes project record while detaching sessions and preserving memories. */
  deleteProject(
    projectKey: string,
    params: {
      readonly confirmed: boolean;
      readonly actorId?: string;
      readonly actorKind?: ActorKind;
      readonly humanApprovalVerified?: boolean;
      readonly attribution?: Partial<AttributionEnvelope>;
    },
  ): DomainResult<DeleteProjectResult> {
    if (!projectKey || projectKey.trim().length === 0) {
      return errResult("INVALID_PROJECT_KEY", "项目标识不能为空");
    }
    if (params?.confirmed !== true) {
      return errResult(
        "CONFIRMATION_REQUIRED",
        "彻底删除项目属于不可逆操作，必须经二次确认（confirmed=true）后执行",
      );
    }
    const gate = this.assertHumanGate(
      {
        actorId: params.actorId ?? "owner",
        actorKind: params.actorKind ?? "human",
        humanApprovalVerified: params.humanApprovalVerified,
        attribution: params.attribution,
      },
      {
        action: "project.delete",
        targetKind: "project",
        targetId: projectKey.trim(),
        denyMessage: "彻底删除项目属于不可逆人门边界，必须由已通过身份校验的你本人显式确认",
        delegationRef: "human_gate:project.delete",
      },
    );
    if (!gate.ok) return gate.result;
    const attr = gate.attr;
    try {
      const existing = this.storage.getProjectDetail(projectKey.trim());
      if (!existing) {
        return errResult("PROJECT_NOT_FOUND", `未找到项目：${projectKey}`);
      }

      const policyRes = this.evaluatePolicy({
        actorKind: attr.actorKind,
        actorId: attr.actorId,
        capability: "project.delete",
        scopeKind: "project",
        scopeId: existing.project.projectId,
        humanApprovalVerified: true,
        auditAction: "project.delete",
        auditTargetKind: "project",
        auditTargetId: existing.project.projectId,
        attribution: attr,
      });
      if (!policyRes.ok || !policyRes.data.allowed) {
        return errResult("POLICY_DENIED", policyRes.ok ? policyRes.data.reason : policyRes.message);
      }

      const deleted = runAuditedControlTx(
        this.storage,
        {
          attr,
          audit: (res) => ({
            action: "project.deleted",
            targetKind: "project",
            targetId: res.projectId,
            reason: `owner_deleted_project(sessions=${res.detachedSessions},streams=${res.removedStreams},docs=${res.detachedDocs},roots=${res.removedRoots},krs=${res.removedKeyResults},stationTasks=${res.removedStationTasks ?? 0},rooms=${res.archivedRooms},tickets=${res.detachedTickets})`,
          }),
          event: (res) => ({
            type: "project.deleted",
            subject: { kind: "project", id: res.projectId },
            payload: {
              projectId: res.projectId,
              key: res.key,
              name: res.name,
              detachedSessions: res.detachedSessions,
              removedStreams: res.removedStreams,
              detachedDocs: res.detachedDocs,
              removedRoots: res.removedRoots,
              removedKeyResults: res.removedKeyResults,
              removedStationTasks: res.removedStationTasks ?? 0,
              archivedRooms: res.archivedRooms,
              detachedTickets: res.detachedTickets,
              memoriesPreserved: true,
            },
            refs: [{ kind: "project", id: res.projectId }],
          }),
        },
        () => this.storage.deleteProject(projectKey.trim()),
      );
      if (!deleted) return errResult("PROJECT_NOT_FOUND", `未找到项目：${projectKey}`);
      return okResult(deleted, [{ kind: "refresh_panel", scope: "projects" }]);
    } catch (err) {
      return errResult("PROJECT_DELETE_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * Adds a local working directory binding to a project (or specific stream).
   * ALWAYS evaluates 6-layer policy `project.root.bind` (including human owners so L2 explicit deny holds).
   */
  addProjectRoot(params: {
    readonly projectKey: string;
    readonly path: string;
    readonly label?: string;
    readonly streamId?: string | null;
    readonly purpose?: "workspace" | "artifacts";
    readonly actorKind?: ActorKind;
    readonly actorId: string;
    readonly humanApprovalVerified?: boolean;
    readonly attribution?: Partial<AttributionEnvelope>;
  }): DomainResult<ProjectRootView> {
    const actorKind: ActorKind = params.actorKind ?? "bot";
    const purpose: "workspace" | "artifacts" = params.purpose === "artifacts" ? "artifacts" : "workspace";
    if (!params.path || params.path.trim().length === 0 || hasPathTraversal(params.path)) {
      return errResult("INVALID_ROOT_PATH", "目录路径无效或包含非法穿越段");
    }
    let attr: AttributionEnvelope;
    if (purpose === "artifacts") {
      const gate = this.assertHumanGate(
        {
          actorId: params.actorId,
          actorKind,
          humanApprovalVerified: params.humanApprovalVerified,
          attribution: params.attribution,
        },
        {
          action: "project.root.bind",
          targetKind: "project_root",
          targetId: params.projectKey,
          denyMessage: "artifacts 成果区目录只能由已通过身份校验的你本人在面板显式绑定；AI/工具不可绑定成果区",
          delegationRef: "human_gate:project.kr.artifact_root",
        },
      );
      if (!gate.ok) return gate.result;
      attr = gate.attr;
    } else {
      attr = resolveAttributionEnvelope({
        actorKind,
        actorId: params.actorId,
        recordedBy: actorKind === "human" ? "panel:projects" : "tool:project_root_bind",
        override: params.attribution,
      });
      const attrCheck = validateAttributionEnvelope(attr);
      if (!attrCheck.ok) {
        return errResult("POLICY_DENIED", attrCheck.reason ?? "四格归属留痕校验失败");
      }
    }
    try {
      const detail = this.storage.getProjectDetail(params.projectKey);
      if (!detail) return errResult("PROJECT_NOT_FOUND", `未找到项目：${params.projectKey}`);

      let effectivePath = params.path.trim();
      if (purpose === "artifacts") {
        if (!this.krDeliveryVerifier) {
          return errResult("KR_DELIVERY_VERIFIER_UNAVAILABLE", "成果区目录校验器未挂载，无法校验目录真实性");
        }
        const rootCheck = this.krDeliveryVerifier.verifyArtifactRoot(effectivePath);
        if (!rootCheck.ok) return errResult(rootCheck.code, rootCheck.message);
        effectivePath = rootCheck.realPath;
      }

      // Always evaluate 6-layer policy (L2 explicit deny overrides human owners too!)
      const check = this.evaluatePolicy({
        actorKind: attr.actorKind,
        actorId: attr.actorId,
        capability: "project.root.bind",
        scopeKind: "project",
        scopeId: detail.project.projectId,
        // Validate the resolved/stored effective path (realpath for artifacts), not only the raw input.
        targetPath: effectivePath,
        reason: params.label,
        auditAction: "project.root.bind",
        auditTargetKind: "project",
        auditTargetId: detail.project.projectId,
        attribution: attr,
      });
      if (!check.ok || !check.data.allowed) {
        return errResult("POLICY_DENIED", check.ok ? check.data.reason : check.message);
      }

      const added = runAuditedControlTx(
        this.storage,
        {
          attr,
          audit: (root) => ({
            action: "project.root.bind",
            targetKind: "project_root",
            targetId: root.rootId,
            reason: `purpose=${root.purpose}`,
          }),
          event: (root) => ({
            type: "project.root_added",
            subject: { kind: "project", id: detail.project.projectId },
            payload: { rootId: root.rootId, path: root.path, label: root.label, streamId: root.streamId, purpose: root.purpose },
            refs: [{ kind: "project", id: detail.project.projectId }],
          }),
        },
        () =>
          this.storage.addProjectRoot({
            projectKey: detail.project.key,
            path: effectivePath,
            label: params.label,
            streamId: params.streamId ?? null,
            addedBy: `${attr.actorKind}:${attr.actorId}`,
            purpose,
          }),
      );
      if (!added) return errResult("ROOT_ADD_FAILED", "绑定工作目录失败");

      return okResult(added, [{ kind: "refresh_panel", scope: "projects" }]);
    } catch (err) {
      return errResult("ROOT_ADD_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  removeProjectRoot(
    projectKey: string,
    rootId: string,
    actorId: string,
    options?: CallAttributionOptions,
  ): DomainResult<{ readonly removed: boolean }> {
    const attr = resolveAttributionEnvelope({
      actorKind: options?.actorKind ?? "human",
      actorId,
      recordedBy: "panel:projects",
      override: options?.attribution,
    });
    try {
      const ok = runAuditedControlTx(
        this.storage,
        {
          attr,
          audit: () => ({
            action: "project.root.unbind",
            targetKind: "project_root",
            targetId: rootId,
            reason: "owner_unbound_directory",
          }),
        },
        () => (this.storage.removeProjectRoot(projectKey, rootId) ? true : null),
      );
      if (!ok) return errResult("ROOT_NOT_FOUND", "未找到对应的工作目录绑定");
      return okResult({ removed: true }, [{ kind: "refresh_panel", scope: "projects" }]);
    } catch (err) {
      return errResult("ROOT_REMOVE_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  createStream(params: {
    readonly projectKey: string;
    readonly name: string;
    readonly description?: string;
    readonly leaderBotId?: string | null;
    readonly weight?: number;
    readonly actorKind?: ActorKind;
    readonly actorId: string;
    readonly attribution?: Partial<AttributionEnvelope>;
  }): DomainResult<StreamView> {
    if (!params.name || params.name.trim().length === 0) {
      return errResult("INVALID_STREAM_NAME", "工作线名称不能为空");
    }
    // v3.1 — a leader membership may never be minted session-less. Stream creation with a
    // leader goes through `SteeringDispatcher.provisionStream` (spawn/bind + compensate stream).
    if (typeof params.leaderBotId === "string" && params.leaderBotId.trim().length > 0) {
      return errResult(
        "PROVISION_REQUIRED",
        "新建工作线并任命负责人必须同时提供 Bot、会话名与角色（leader 还需工作线），并经统一 provisioning 绑定原生会话",
      );
    }
    const attr = resolveAttributionEnvelope({
      actorKind: params.actorKind ?? "panel",
      actorId: params.actorId,
      recordedBy: "domain:stream_create",
      override: params.attribution,
    });
    try {
      const created = this.storage.runControlTx(() => {
        const st = this.storage.createStream({ ...params, leaderBotId: null });
        if (!st) return null;
        this.storage.appendEvent({
          type: "stream.created",
          actor: { kind: attr.actorKind, id: attr.actorId },
          subject: { kind: "stream", id: st.streamId },
          payload: { projectId: st.projectId, name: st.name, leaderBotId: st.leaderBotId, weight: st.progressWeight },
          refs: [
            { kind: "project", id: st.projectId },
            { kind: "stream", id: st.streamId },
          ],
          traceId: nextId("trace"),
        });
        return st;
      });
      if (!created) return errResult("PROJECT_NOT_FOUND", `未找到项目：${params.projectKey}`);
      return okResult(created, [{ kind: "refresh_panel", scope: "projects" }]);
    } catch (err) {
      return errResult("STREAM_CREATE_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  updateStreamLeader(
    projectKey: string,
    streamId: string,
    leaderBotId: string | null,
    actorId: string,
    leaderSessionUid?: string | null,
    options?: CallAttributionOptions,
    sessionTitle?: string | null,
  ): DomainResult<StreamView> {
    if (!projectKey || projectKey.trim().length === 0) return errResult("INVALID_PROJECT_KEY", "项目标识不能为空");
    if (!streamId || streamId.trim().length === 0) return errResult("STREAM_REQUIRED", "缺少工作线标识");
    const attr = resolveAttributionEnvelope({
      actorKind: options?.actorKind ?? "human",
      actorId,
      recordedBy: "panel:projects",
      override: options?.attribution,
    });
    try {
      const cleanLeaderBotId =
        typeof leaderBotId === "string" && leaderBotId.trim().length > 0 ? leaderBotId.trim() : null;
      const detailRes = this.getProjectDetail(projectKey.trim());
      if (!detailRes.ok) return errResult(detailRes.code, detailRes.message);
      const detail = detailRes.data;
      const before = this.storage.listProjectMemberships(detail.project.projectId);
      const prevLeader = before.find((m) => m.role === "leader" && m.streamId === streamId.trim()) ?? null;
      const prevSessionUid = prevLeader?.sessionUid ?? null;

      if (cleanLeaderBotId) {
        const draft = validateProjectRoleProvisionDraft({
          botId: cleanLeaderBotId,
          role: "leader",
          streamId: streamId.trim(),
          sessionTitle,
          sessionUid: leaderSessionUid,
        });
        if (!draft.ok) return errResult(draft.code, draft.message);
        if (!draft.value.sessionUid) {
          return errResult(
            "SESSION_REQUIRED",
            "改派工作线负责人必须绑定原生会话：选择已有会话（leaderSessionUid）或通过统一 provisioning 拉起新会话（必填会话名）",
          );
        }
        const check = this.validateProjectRoleProvision({
          projectKey: detail.project.key,
          botId: draft.value.botId,
          role: "leader",
          streamId: draft.value.streamId,
          sessionTitle: draft.value.sessionTitle,
          sessionUid: draft.value.sessionUid,
        });
        if (!check.ok) return errResult(check.code, check.message);
        const sess = check.data.session!;
        const updated = this.storage.runControlTx(() => {
          const st = this.storage.updateStreamLeader(
            detail.project.key,
            streamId.trim(),
            draft.value.botId,
            draft.value.sessionUid,
          );
          if (!st) return null;
          this.storage.upsertSession({
            host: sess.host,
            sessionId: sess.sessionId,
            botId: draft.value.botId,
            projectId: st.projectId,
            streamId: st.streamId,
            title: draft.value.sessionTitle,
            status: sess.status,
            skipAutoMatch: true,
          });
          const leaderTraceId = nextId("trace");
          const leaderEvt = this.storage.appendEvent({
            type: "stream.leader_assigned",
            actor: { kind: attr.actorKind, id: attr.actorId },
            subject: { kind: "stream", id: st.streamId },
            payload: {
              leaderBotId: st.leaderBotId,
              leaderSessionUid: st.leaderSessionUid,
              sessionTitle: draft.value.sessionTitle,
              role: "leader",
            },
            refs: [
              { kind: "project", id: st.projectId },
              { kind: "stream", id: st.streamId },
            ],
            traceId: leaderTraceId,
          });
          this.storage.appendAudit({
            actorKind: attr.actorKind,
            actorId: attr.actorId,
            action: "project.role.assign",
            targetKind: "stream",
            targetId: st.streamId,
            decision: "allow",
            reason: `role=leader,stream=${st.streamId},bot=${draft.value.botId}`,
            traceId: leaderTraceId,
            eventId: leaderEvt.eventId,
            onBehalfOf: attr.onBehalfOf,
            recordedBy: attr.recordedBy,
            delegationRef: attr.delegationRef,
          });
          return st;
        });
        if (!updated) return errResult("STREAM_NOT_FOUND", "未找到对应工作线");
        // v3.1 P1-1b: an explicit re-bind to a live session starts a new lifecycle; drop the
        // previous retirement outcome so a later retirement archives the host session again.
        this.clearHostRetirementOutcomeForSessionUid(draft.value.sessionUid);
        if (prevSessionUid && prevSessionUid !== draft.value.sessionUid) {
          this.retireRoleSessionIfUnbound(prevSessionUid, "stream_leader_replaced");
        }
        return okResult(updated, [{ kind: "refresh_panel", scope: "projects" }]);
      }

      const updated = this.storage.runControlTx(() => {
        const st = this.storage.updateStreamLeader(projectKey.trim(), streamId.trim(), null, null);
        if (!st) return null;
        this.storage.appendEvent({
          type: "stream.leader_assigned",
          actor: { kind: attr.actorKind, id: attr.actorId },
          subject: { kind: "stream", id: st.streamId },
          payload: { leaderBotId: st.leaderBotId, leaderSessionUid: st.leaderSessionUid },
          refs: [
            { kind: "project", id: st.projectId },
            { kind: "stream", id: st.streamId },
          ],
          traceId: nextId("trace"),
        });
        return st;
      });
      if (!updated) return errResult("STREAM_NOT_FOUND", "未找到对应工作线");
      if (prevSessionUid) this.retireRoleSessionIfUnbound(prevSessionUid, "stream_leader_cleared");
      return okResult(updated, [{ kind: "refresh_panel", scope: "projects" }]);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.startsWith("STREAM_NOT_FOUND:")) return errResult("STREAM_NOT_FOUND", msg.slice("STREAM_NOT_FOUND:".length).trim());
      if (msg.startsWith("BOT_NOT_FOUND:")) return errResult("BOT_NOT_FOUND", msg.slice("BOT_NOT_FOUND:".length).trim());
      return errResult("STREAM_LEADER_FAILED", msg);
    }
  }

  setProjectGovernance(
    projectKey: string,
    patch: { readonly defaultBotId?: string | null; readonly leaderQuestionIntercept?: boolean },
    actorId: string,
    options?: CallAttributionOptions,
  ): DomainResult<ProjectSummaryView> {
    if (typeof patch.defaultBotId === "string" && patch.defaultBotId.trim().length > 0) {
      return errResult(
        "PROVISION_REQUIRED",
        "变更项目经理必须同时提供 Bot、会话名与角色，并经统一 provisioning 绑定原生会话后写入（请使用角色 provisioning 入口）",
      );
    }
    const attr = resolveAttributionEnvelope({
      actorKind: options?.actorKind ?? "human",
      actorId,
      recordedBy: "panel:projects",
      override: options?.attribution,
    });
    try {
      let prevPmSessionUid: string | null = null;
      if (patch.defaultBotId === null) {
        const detailRes = this.getProjectDetail(projectKey);
        if (detailRes.ok) {
          const pm = (detailRes.data.memberships ?? []).find((m) => m.role === "pm" && m.status === "active");
          prevPmSessionUid = pm?.sessionUid ?? null;
        }
      }
      const updated = runAuditedControlTx(
        this.storage,
        {
          attr,
          audit: (proj) => ({
            action: "project.governance.update",
            targetKind: "project",
            targetId: proj.projectId,
            reason: `intercept=${String(proj.leaderQuestionIntercept)}`,
          }),
        },
        () => this.storage.setProjectGovernance(projectKey, patch),
      );
      if (!updated) return errResult("PROJECT_NOT_FOUND", `未找到项目：${projectKey}`);
      if (patch.defaultBotId === null && prevPmSessionUid) {
        this.retireRoleSessionIfUnbound(prevPmSessionUid, "project_pm_cleared");
      }
      return okResult(updated, [{ kind: "refresh_panel", scope: "projects" }]);
    } catch (err) {
      return errResult("PROJECT_GOVERNANCE_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * @deprecated v3.1 — AI / legacy callers may NO LONGER create or mutate Key Results, status or
   * progress directly. Use the Owner-gated KR methods (`proposeKeyResult`, `createKeyResult`,
   * `updateKeyResultDefinition`, ...) instead. Kept as a non-throwing tombstone for compatibility.
   */
  upsertKeyResult(_params: {
    readonly projectKey: string;
    readonly krId?: string;
    readonly streamId?: string | null;
    readonly title: string;
    readonly acceptance?: string;
    readonly status?: ProjectKeyResultView["status"];
    readonly ownerBotId?: string | null;
    readonly progressPct?: number;
    readonly actorKind?: ActorKind;
    readonly actorId: string;
    readonly attribution?: Partial<AttributionEnvelope>;
  }): DomainResult<ProjectKeyResultView> {
    return errResult(
      "KR_UPSERT_DEPRECATED",
      "upsertKeyResult 已废弃：AI/旧调用不得直接写入关键成果、status 或 progressPct；请用 superfish_propose_key_result 提议（你认可），你用 createKeyResult/updateKeyResultDefinition 维护定义",
    );
  }

  /** @deprecated v3.1 — KRs are never hard-deleted; Owner retires them via `retireKeyResult`. */
  deleteKeyResult(_krId: string): DomainResult<{ readonly deleted: boolean }> {
    return errResult(
      "KR_DELETE_DEPRECATED",
      "deleteKeyResult 已废弃：关键成果不可硬删（交付证据保留历史），请由你退役（retireKeyResult）",
    );
  }

  // ── v3.1 KR Governance: Owner-only approval/edit/acceptance + bot propose/submit ────────────

  private recordKrAudit(
    attr: AttributionEnvelope,
    action: string,
    targetKind: string,
    targetId: string,
    decision: "allow" | "deny",
    reason: string,
    traceId: string,
    eventId?: string,
  ): void {
    this.storage.appendAudit({
      actorKind: attr.actorKind,
      actorId: attr.actorId,
      action,
      targetKind,
      targetId,
      decision,
      reason,
      traceId,
      ...(eventId ? { eventId } : {}),
      onBehalfOf: attr.onBehalfOf,
      recordedBy: attr.recordedBy,
      delegationRef: attr.delegationRef,
    });
  }

  /**
   * Single fail-closed human-gate primitive (R-07). A gate passes ONLY when:
   *  - the attribution is a real human AND the trusted transport explicitly asserted
   *    `humanApprovalVerified === true` (never inferred from `actorKind`);
   *  - the provenance is not a tool channel and the actor id is not a non-human principal;
   *  - all four attribution slots (actor / onBehalfOf / recordedBy / delegationRef) are complete.
   * Every rejection appends an immutable deny audit row and returns a typed DomainResult error.
   */
  private assertHumanGate(params: HumanGateParams, gate: HumanGateSpec): HumanGateDecision {
    return evaluateHumanGate(this.storage, params, gate);
  }

  /** Function lifecycle gates: legacy panel attribution, but the identity/deny checks live in the kernel. */
  private functionHumanGate(
    actorId: string,
    options: CallAttributionOptions | undefined,
    gate: {
      readonly action: string;
      readonly targetKind: string;
      readonly targetId: string;
      readonly denyMessage: string;
      readonly denyReason: string;
      readonly delegationRef: string;
    },
  ): HumanGateDecision {
    const attr = resolveAttributionEnvelope({
      actorKind: options?.actorKind ?? "human",
      actorId,
      recordedBy: "panel:human_gate",
      delegationRef: gate.delegationRef,
      override: options?.attribution,
    });
    return this.assertHumanGate(
      {
        actorId: attr.actorId,
        actorKind: attr.actorKind,
        humanApprovalVerified: options?.humanApprovalVerified ?? attr.actorKind === "human",
        attribution: attr,
      },
      {
        action: gate.action,
        targetKind: gate.targetKind,
        targetId: gate.targetId,
        denyMessage: gate.denyMessage,
        denyReason: gate.denyReason,
        recordedBy: "panel:human_gate",
        delegationRef: gate.delegationRef,
        auditIncompleteAttribution: false,
      },
    );
  }

  /**
   * Human-gate guard for KR Owner actions. Delegates to the single fail-closed primitive.
   */
  private krHumanGate(
    params: {
      readonly actorId: string;
      readonly actorKind?: ActorKind;
      readonly humanApprovalVerified?: boolean;
      readonly attribution?: Partial<AttributionEnvelope>;
    },
    gate: { readonly action: string; readonly targetKind: string; readonly targetId: string; readonly denyMessage: string },
  ): { readonly ok: true; readonly attr: AttributionEnvelope } | { readonly ok: false; readonly result: DomainResult<never> } {
    return this.assertHumanGate(params, {
      ...gate,
      recordedBy: "panel:human_gate",
      delegationRef: `human_gate:${gate.action}`,
    });
  }

  private krProposalProjectMatches(projectKey: string | undefined, projectId: string): boolean {
    if (!projectKey) return true;
    const detail = this.storage.getProjectDetail(projectKey);
    return detail !== null && detail.project.projectId === projectId;
  }

  private krKeyResultProjectMatches(projectKey: string | undefined, projectId: string): boolean {
    if (!projectKey) return true;
    const detail = this.storage.getProjectDetail(projectKey);
    return detail !== null && detail.project.projectId === projectId;
  }

  /**
   * Resolve every directory that may hold a path delivery's evidence for this project:
   *  1. Owner-configured `purpose='artifacts'` roots (explicit extra evidence areas), plus
   *     roots previously materialized for session workspaces;
   *  2. each project-bound session's own workspace cwd (active, idle, closed, archived history),
   *     materialized on demand as a real `sf_project_roots` row so `sf_kr_deliveries.root_id`
   *     FK / CHECK and acceptance-time re-verification survive the session closing or leaving.
   * Explicit roots come first for relative targets; sessions follow in deterministic
   * (active-first) order; duplicate paths collapse onto the explicit row. Only path
   * verification paths (submit / accept / reverify) call this — never a read-only GET.
   */
  private resolveKrVerificationRoots(
    projectId: string,
    options?: { readonly preferredRootId?: string | null },
  ): KrVerificationRoot[] {
    const roots: KrVerificationRoot[] = [];
    const seen = new Set<string>();
    const add = (r: { readonly rootId: string; readonly path: string }): void => {
      const key = comparablePathKey(r.path);
      if (!key || seen.has(key)) return;
      seen.add(key);
      roots.push({ rootId: r.rootId, projectId, path: r.path, purpose: "artifacts" });
    };

    let projectRoots: readonly ProjectRootView[] = [];
    try {
      projectRoots = this.storage.listProjectRoots(projectId);
    } catch {
      projectRoots = [];
    }
    // Accept/reverify: the delivery's original root row goes first when it still exists.
    if (options?.preferredRootId) {
      const preferred = projectRoots.find((r) => r.rootId === options.preferredRootId);
      if (preferred) add(preferred);
    }
    for (const r of projectRoots) {
      if (r.purpose === "artifacts") add(r);
    }

    let cwds: readonly string[] = [];
    try {
      cwds = this.storage.listProjectSessionWorkspaceCwds(projectId);
    } catch {
      cwds = [];
    }
    for (const rawCwd of cwds) {
      const cwd = typeof rawCwd === "string" ? rawCwd.trim() : "";
      if (!cwd) continue;
      const key = comparablePathKey(cwd);
      if (!key || seen.has(key)) continue;
      let ensured: ProjectRootView | null = null;
      try {
        ensured = this.storage.ensureSessionWorkspaceRoot(projectId, cwd, "会话工作区");
      } catch {
        ensured = null;
      }
      // null = cwd is not an existing absolute directory: skip (never create a dangling root).
      if (ensured) add(ensured);
    }
    return roots;
  }

  listKeyResultProposals(projectKeyOrId: string, status?: KrProposalStatus): DomainResult<readonly KrProposalView[]> {
    try {
      return okResult(this.storage.listKrProposals(projectKeyOrId, status));
    } catch (err) {
      return errResult("KR_PROPOSAL_LIST_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  getKeyResultProposal(proposalId: string): DomainResult<KrProposalView> {
    try {
      const prop = this.storage.getKrProposal(proposalId);
      if (!prop) return errResult("KR_PROPOSAL_NOT_FOUND", `未找到 KR 提案：${proposalId}`);
      return okResult(prop);
    } catch (err) {
      return errResult("KR_PROPOSAL_GET_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  listKeyResultDeliveries(krId: string): DomainResult<readonly KrDeliveryView[]> {
    try {
      return okResult(this.storage.listKrDeliveries(krId));
    } catch (err) {
      return errResult("KR_DELIVERY_LIST_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  getKeyResult(krId: string): DomainResult<ProjectKeyResultView> {
    try {
      const kr = this.storage.getKeyResult(krId);
      if (!kr) return errResult("KR_NOT_FOUND", `未找到关键成果：${krId}`);
      return okResult(kr);
    } catch (err) {
      return errResult("KR_GET_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  getKeyResultDelivery(deliveryId: string): DomainResult<KrDeliveryView> {
    try {
      const d = this.storage.getKrDelivery(deliveryId);
      if (!d) return errResult("KR_DELIVERY_NOT_FOUND", `未找到交付证据：${deliveryId}`);
      return okResult(d);
    } catch (err) {
      return errResult("KR_DELIVERY_GET_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  listKeyResultNudgeCandidates(
    projectKeyOrId: string | null = null,
    options?: { readonly now?: string; readonly staleAfterHours?: number },
  ): DomainResult<readonly KrNudgeCandidateView[]> {
    try {
      return okResult(this.storage.listKrNudgeCandidates(projectKeyOrId, options));
    } catch (err) {
      return errResult("KR_NUDGE_LIST_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * Propose a KR definition (create / revise / adopt_legacy). Bots may call this via
   * `superfish_propose_key_result`; proposals NEVER enter the canonical KR list until Owner
   * approves. Four business fields + explicit `requiredKinds` are mandatory.
   */
  proposeKeyResult(params: {
    readonly projectKey: string;
    readonly krId?: string | null;
    readonly baseVersion?: number;
    readonly title: string;
    readonly deliverable: string;
    readonly visibleOutcome: string;
    readonly acceptance: string;
    readonly requiredKinds?: unknown;
    readonly deliverableSpec?: unknown;
    readonly streamId?: string | null;
    readonly ownerBotId?: string | null;
    readonly dueAt?: string | null;
    readonly rationale?: string;
    readonly sourceMessageId?: string | null;
    readonly openQuestions?: readonly string[];
    readonly proposedById?: string;
    readonly proposedByKind?: "bot" | "human" | "panel";
    readonly actorKind?: ActorKind;
    readonly actorId: string;
    readonly attribution?: Partial<AttributionEnvelope>;
  }): DomainResult<KrProposalView> {
    if (!params.projectKey || params.projectKey.trim().length === 0) {
      return errResult("INVALID_PROJECT_KEY", "项目标识不能为空");
    }
    const fields = validateKrDefinitionFields(params);
    if (!fields.ok) return errResult(fields.code, fields.message);
    if (params.deliverableSpec === undefined && params.requiredKinds === undefined) {
      return errResult(
        "INVALID_KR_PROPOSAL",
        "requiredKinds 必填：至少指定一种交付证据类型（link 和/或 path），未问清请先写 openQuestions 并询问你",
      );
    }
    const specParsed = params.deliverableSpec !== undefined
      ? parseDeliverableSpec(params.deliverableSpec)
      : parseDeliverableSpec(params.requiredKinds);
    if (!specParsed.ok) return errResult(specParsed.code, specParsed.message);
    let dueValue: string | null | undefined = undefined;
    if (params.dueAt !== undefined) {
      const due = normalizeDueAt(params.dueAt);
      if (!due.ok) return errResult(due.code, due.message);
      dueValue = due.value;
    }
    const proposedByKind = params.proposedByKind ?? "bot";
    const attr = resolveAttributionEnvelope({
      actorKind: params.actorKind ?? (proposedByKind === "bot" ? "bot" : "human"),
      actorId: params.actorId,
      recordedBy: proposedByKind === "bot" ? "tool:propose_kr" : "panel:projects",
      override: params.attribution,
    });
    const attrCheck = validateAttributionEnvelope(attr);
    if (!attrCheck.ok) return errResult("INVALID_ATTRIBUTION", attrCheck.reason ?? "四格归属留痕校验失败");
    try {
      const created = runAuditedControlTx(
        this.storage,
        {
          attr,
          audit: (prop) => ({
            action: "project.kr.propose",
            targetKind: "kr_proposal",
            targetId: prop.proposalId,
            reason: `kind=${prop.kind} base_v${prop.baseVersion} requiredKinds=${prop.requiredKinds.join("+")}`,
          }),
          event: (prop) => {
            const refs: Array<{ kind: string; id: string }> = [
              { kind: "project", id: prop.projectId },
              { kind: "kr_proposal", id: prop.proposalId },
            ];
            if (prop.krId) refs.push({ kind: "key_result", id: prop.krId });
            return {
              type: "project.kr_proposal_proposed",
              subject: { kind: "kr_proposal", id: prop.proposalId },
              payload: {
                projectId: prop.projectId,
                krId: prop.krId,
                kind: prop.kind,
                baseVersion: prop.baseVersion,
                title: prop.title,
                requiredKinds: prop.requiredKinds,
                proposedByKind: prop.proposedByKind,
                proposedById: prop.proposedById,
                openQuestions: prop.openQuestions,
              },
              refs,
            };
          },
        },
        () =>
          this.storage.createKrProposal({
            projectKey: params.projectKey.trim(),
            krId: params.krId ?? null,
            baseVersion: params.baseVersion,
            title: fields.value.title,
            deliverable: fields.value.deliverable,
            visibleOutcome: fields.value.visibleOutcome,
            acceptance: fields.value.acceptance,
            spec: specParsed.spec,
            streamId: params.streamId,
            ownerBotId: params.ownerBotId,
            dueAt: dueValue,
            rationale: (params.rationale ?? "").trim(),
            openQuestions: normalizeOpenQuestions(params.openQuestions),
            sourceMessageId: params.sourceMessageId ?? null,
            proposedByKind,
            proposedById: params.proposedById?.trim() || attr.actorId,
          }),
      );
      if (!created) return errResult("PROJECT_NOT_FOUND", `未找到项目：${params.projectKey}`);
      return okResult(created, [{ kind: "refresh_panel", scope: "projects" }]);
    } catch (err) {
      return krResultFromError(err, "KR_PROPOSE_FAILED");
    }
  }

  /** Human Gate ONLY (Owner panel / EngineForPanel; NEVER on EngineForTools). */
  approveKeyResultProposal(params: {
    readonly proposalId: string;
    readonly projectKey?: string;
    readonly actorId: string;
    readonly note?: string;
    readonly edits?: Record<string, unknown> | null;
    readonly actorKind?: ActorKind;
    readonly humanApprovalVerified?: boolean;
    readonly attribution?: Partial<AttributionEnvelope>;
  }): DomainResult<{ readonly proposal: KrProposalView; readonly keyResult: ProjectKeyResultView }> {
    if (!params.proposalId || params.proposalId.trim().length === 0) {
      return errResult("INVALID_PROPOSAL_ID", "KR 提案标识不能为空");
    }
    const gate = this.krHumanGate(params, {
      action: "project.kr.approve",
      targetKind: "kr_proposal",
      targetId: params.proposalId.trim(),
      denyMessage: "KR 定义认可/编辑采纳属于不可代人门，必须由已通过身份校验的你本人显式确认；AI/工具不得批准",
    });
    if (!gate.ok) return gate.result;
    const attr = gate.attr;
    const normalizedEdits = normalizeKrOwnerEdits(params.edits);
    if (!normalizedEdits.ok) return errResult(normalizedEdits.code, normalizedEdits.message);
    try {
      const probe = this.storage.getKrProposal(params.proposalId.trim());
      if (!probe) return errResult("KR_PROPOSAL_NOT_FOUND", `未找到 KR 提案：${params.proposalId}`);
      if (!this.krProposalProjectMatches(params.projectKey, probe.projectId)) {
        return errResult("KR_PROPOSAL_NOT_FOUND", `未找到 KR 提案：${params.proposalId}`);
      }
      const settled = runAuditedControlTx(
        this.storage,
        {
          attr,
          audit: (res) => ({
            action: "project.kr.approve",
            targetKind: "kr_proposal",
            targetId: res.proposal.proposalId,
            reason: `owner_approved kind=${res.proposal.kind} applied_v${res.proposal.appliedVersion}${res.proposal.editedByOwner ? " edited_by_owner" : ""}`,
          }),
          events: (res) => {
            const kr = res.keyResult;
            const out: AuditedControlEvent[] = [
              {
                type: "project.kr_proposal_approved",
                subject: { kind: "kr_proposal", id: res.proposal.proposalId },
                payload: {
                  projectId: kr.projectId,
                  krId: kr.krId,
                  kind: res.proposal.kind,
                  appliedVersion: res.proposal.appliedVersion,
                  editedByOwner: res.proposal.editedByOwner,
                  title: kr.title,
                  lifecycle: kr.lifecycle,
                  note: res.proposal.decisionNote,
                },
                refs: [
                  { kind: "project", id: kr.projectId },
                  { kind: "kr_proposal", id: res.proposal.proposalId },
                  { kind: "key_result", id: kr.krId },
                ],
              },
            ];
            if (res.proposal.kind !== "create" || res.proposal.editedByOwner) {
              out.push({
                type: "project.kr_definition_edited",
                subject: { kind: "key_result", id: kr.krId },
                payload: {
                  projectId: kr.projectId,
                  krId: kr.krId,
                  version: kr.version,
                  viaProposalId: res.proposal.proposalId,
                  kind: res.proposal.kind,
                  editedByOwner: res.proposal.editedByOwner,
                },
                refs: [
                  { kind: "project", id: kr.projectId },
                  { kind: "key_result", id: kr.krId },
                ],
              });
            }
            for (const peerId of res.supersededProposalIds) {
              out.push({
                type: "project.kr_proposal_superseded",
                subject: { kind: "kr_proposal", id: peerId },
                payload: { projectId: kr.projectId, krId: kr.krId, supersededBy: res.proposal.proposalId },
                refs: [
                  { kind: "project", id: kr.projectId },
                  { kind: "kr_proposal", id: peerId },
                  { kind: "kr_proposal", id: res.proposal.proposalId },
                ],
              });
            }
            return out;
          },
        },
        () =>
          this.storage.settleKrProposalApproval(
            params.proposalId.trim(),
            attr.actorId,
            normalizedEdits.edits,
            params.note ?? "",
          ),
      );
      if (!settled) return errResult("KR_PROPOSAL_NOT_FOUND", `未找到 KR 提案：${params.proposalId}`);
      return okResult(
        { proposal: settled.proposal, keyResult: settled.keyResult },
        [{ kind: "refresh_panel", scope: "projects" }],
      );
    } catch (err) {
      return krResultFromError(err, "KR_APPROVE_FAILED");
    }
  }

  /** Human Gate ONLY (Owner panel / EngineForPanel; NEVER on EngineForTools). */
  rejectKeyResultProposal(params: {
    readonly proposalId: string;
    readonly projectKey?: string;
    readonly actorId: string;
    readonly note?: string;
    readonly actorKind?: ActorKind;
    readonly humanApprovalVerified?: boolean;
    readonly attribution?: Partial<AttributionEnvelope>;
  }): DomainResult<KrProposalView> {
    if (!params.proposalId || params.proposalId.trim().length === 0) {
      return errResult("INVALID_PROPOSAL_ID", "KR 提案标识不能为空");
    }
    const gate = this.krHumanGate(params, {
      action: "project.kr.reject",
      targetKind: "kr_proposal",
      targetId: params.proposalId.trim(),
      denyMessage: "KR 提案裁决属于不可代人门，必须由已通过身份校验的你本人操作；AI/工具不得驳回或批准",
    });
    if (!gate.ok) return gate.result;
    const attr = gate.attr;
    try {
      const probe = this.storage.getKrProposal(params.proposalId.trim());
      if (!probe) return errResult("KR_PROPOSAL_NOT_FOUND", `未找到 KR 提案：${params.proposalId}`);
      if (!this.krProposalProjectMatches(params.projectKey, probe.projectId)) {
        return errResult("KR_PROPOSAL_NOT_FOUND", `未找到 KR 提案：${params.proposalId}`);
      }
      const rejected = runAuditedControlTx(
        this.storage,
        {
          attr,
          audit: (prop) => ({
            action: "project.kr.reject",
            targetKind: "kr_proposal",
            targetId: prop.proposalId,
            reason: prop.decisionNote || "owner_rejected_kr_proposal",
          }),
          event: (prop) => {
            const refs: Array<{ kind: string; id: string }> = [
              { kind: "project", id: prop.projectId },
              { kind: "kr_proposal", id: prop.proposalId },
            ];
            if (prop.krId) refs.push({ kind: "key_result", id: prop.krId });
            return {
              type: "project.kr_proposal_rejected",
              subject: { kind: "kr_proposal", id: prop.proposalId },
              payload: { projectId: prop.projectId, krId: prop.krId, kind: prop.kind, note: prop.decisionNote },
              refs,
            };
          },
        },
        () => this.storage.rejectKrProposal(params.proposalId.trim(), attr.actorId, params.note ?? ""),
      );
      if (!rejected) return errResult("KR_PROPOSAL_NOT_FOUND", `未找到 KR 提案：${params.proposalId}`);
      return okResult(rejected, [{ kind: "refresh_panel", scope: "projects" }]);
    } catch (err) {
      return krResultFromError(err, "KR_REJECT_FAILED");
    }
  }

  /** Human Gate ONLY: Owner directly creates an active v1 KR (approved_by=owner). */
  createKeyResult(params: {
    readonly projectKey: string;
    readonly title: string;
    readonly deliverable: string;
    readonly visibleOutcome: string;
    readonly acceptance: string;
    readonly requiredKinds?: unknown;
    readonly deliverableSpec?: unknown;
    readonly streamId?: string | null;
    readonly ownerBotId?: string | null;
    readonly dueAt?: string | null;
    readonly actorId: string;
    readonly actorKind?: ActorKind;
    readonly humanApprovalVerified?: boolean;
    readonly attribution?: Partial<AttributionEnvelope>;
  }): DomainResult<ProjectKeyResultView> {
    const gate = this.krHumanGate(params, {
      action: "project.kr.create",
      targetKind: "project",
      targetId: params.projectKey,
      denyMessage: "KR 定义只能由已通过身份校验的你本人创建或认可；AI/工具只能提议，不得直接创建生效 KR",
    });
    if (!gate.ok) return gate.result;
    const attr = gate.attr;
    const fields = validateKrDefinitionFields(params);
    if (!fields.ok) return errResult(fields.code, fields.message);
    if (params.deliverableSpec === undefined && params.requiredKinds === undefined) {
      return errResult("INVALID_KR_DELIVERABLE_SPEC", "创建 KR 必须明确 requiredKinds：至少要求一种交付证据（link 和/或 path）");
    }
    const specParsed = params.deliverableSpec !== undefined
      ? parseDeliverableSpec(params.deliverableSpec)
      : parseDeliverableSpec(params.requiredKinds);
    if (!specParsed.ok) return errResult(specParsed.code, specParsed.message);
    const due = normalizeDueAt(params.dueAt ?? null);
    if (!due.ok) return errResult(due.code, due.message);
    const streamId = typeof params.streamId === "string" && params.streamId.trim() ? params.streamId.trim() : null;
    const ownerBotId = typeof params.ownerBotId === "string" && params.ownerBotId.trim() ? params.ownerBotId.trim() : null;
    try {
      const saved = runAuditedControlTx(
        this.storage,
        {
          attr,
          audit: (kr) => ({
            action: "project.kr.create",
            targetKind: "key_result",
            targetId: kr.krId,
            reason: `owner_created_v1 requiredKinds=${kr.requiredKinds.join("+")}`,
          }),
          event: (kr) => ({
            type: "project.kr_created",
            subject: { kind: "key_result", id: kr.krId },
            payload: {
              projectId: kr.projectId,
              krId: kr.krId,
              title: kr.title,
              lifecycle: kr.lifecycle,
              version: kr.version,
              requiredKinds: kr.requiredKinds,
              approvedBy: attr.actorId,
            },
            refs: [
              { kind: "project", id: kr.projectId },
              { kind: "key_result", id: kr.krId },
            ],
          }),
        },
        () =>
          this.storage.createKr({
            projectKey: params.projectKey.trim(),
            fields: fields.value,
            spec: specParsed.spec,
            streamId,
            ownerBotId,
            dueAt: due.value,
            actorId: attr.actorId,
          }),
      );
      if (!saved) return errResult("PROJECT_NOT_FOUND", `未找到项目：${params.projectKey}`);
      return okResult(saved, [{ kind: "refresh_panel", scope: "projects" }]);
    } catch (err) {
      return krResultFromError(err, "KR_CREATE_FAILED");
    }
  }

  /**
   * Human Gate ONLY: Owner edits a KR definition with optimistic lock (`baseVersion`). Never touches
   * lifecycle / status / progress_pct / achieved_*. Conflicts return `KR_VERSION_CONFLICT` (HTTP 409).
   */
  updateKeyResultDefinition(params: {
    readonly krId: string;
    readonly projectKey?: string;
    readonly baseVersion: number;
    readonly edits: Record<string, unknown>;
    readonly actorId: string;
    readonly actorKind?: ActorKind;
    readonly humanApprovalVerified?: boolean;
    readonly attribution?: Partial<AttributionEnvelope>;
  }): DomainResult<ProjectKeyResultView> {
    const gate = this.krHumanGate(params, {
      action: "project.kr.update",
      targetKind: "key_result",
      targetId: params.krId,
      denyMessage: "KR 定义编辑只能由已通过身份校验的你本人操作；AI/工具只能提交修改提案",
    });
    if (!gate.ok) return gate.result;
    const attr = gate.attr;
    if (typeof params.baseVersion !== "number" || !Number.isInteger(params.baseVersion) || params.baseVersion < 1) {
      return errResult("INVALID_BASE_VERSION", "编辑 KR 定义必须提供整数 baseVersion（乐观锁）");
    }
    const normalized = normalizeKrOwnerEdits(params.edits);
    if (!normalized.ok) return errResult(normalized.code, normalized.message);
    if (!normalized.edits) return errResult("INVALID_KR_EDIT", "没有可更新的 KR 定义字段");
    const edits = normalized.edits;
    try {
      const current = this.storage.getKeyResult(params.krId);
      if (!current) return errResult("KR_NOT_FOUND", `未找到关键成果：${params.krId}`);
      if (!this.krKeyResultProjectMatches(params.projectKey, current.projectId)) {
        return errResult("KR_NOT_FOUND", `未找到关键成果：${params.krId}`);
      }
      if (current.lifecycle === "retired") {
        return errResult("KR_STATE_CONFLICT", "已退役的关键成果不可编辑（请先由你重新开启）");
      }
      if (current.lifecycle === "achieved") {
        return errResult(
          KR_ACHIEVED_REOPEN_REQUIRED,
          "已达成 KR 需先重新开启再修改（请先由你执行 reopenKeyResult 后再编辑）",
        );
      }
      if (current.version !== params.baseVersion) {
        return errResult(
          "KR_VERSION_CONFLICT",
          `关键成果已被修改（当前 v${current.version}，提交基于 v${params.baseVersion}），请刷新后重试`,
        );
      }
      const fields = validateKrDefinitionFields({
        title: edits.title !== undefined ? edits.title : current.title,
        deliverable: edits.deliverable !== undefined ? edits.deliverable : current.deliverable,
        visibleOutcome: edits.visibleOutcome !== undefined ? edits.visibleOutcome : current.visibleOutcome,
        acceptance: edits.acceptance !== undefined ? edits.acceptance : current.acceptance,
      });
      if (!fields.ok) return errResult(fields.code, fields.message);
      let spec = current.deliverableSpec;
      if (edits.deliverableSpec !== undefined || edits.requiredKinds !== undefined) {
        const parsed = parseDeliverableSpec(edits.deliverableSpec !== undefined ? edits.deliverableSpec : edits.requiredKinds);
        if (!parsed.ok) return errResult(parsed.code, parsed.message);
        spec = parsed.spec;
      }
      const streamId = edits.streamId !== undefined
        ? (typeof edits.streamId === "string" && edits.streamId.trim() ? edits.streamId.trim() : null)
        : current.streamId;
      const ownerBotId = edits.ownerBotId !== undefined
        ? (typeof edits.ownerBotId === "string" && edits.ownerBotId.trim() ? edits.ownerBotId.trim() : null)
        : current.ownerBotId;
      const dueRaw = edits.dueAt !== undefined ? edits.dueAt : current.dueAt;
      const due = normalizeDueAt(dueRaw);
      if (!due.ok) return errResult(due.code, due.message);
      const changedKeys = Object.keys(edits);
      let pendingPeers: readonly KrProposalView[] = [];
      const saved = runAuditedControlTx(
        this.storage,
        {
          attr,
          audit: (kr) => ({
            action: "project.kr.update",
            targetKind: "key_result",
            targetId: kr.krId,
            reason: `owner_edited_v${kr.version} fields=${changedKeys.join(",")} lifecycle=${kr.lifecycle}`,
          }),
          events: (kr) => {
            const out: AuditedControlEvent[] = [
              {
                type: "project.kr_definition_edited",
                subject: { kind: "key_result", id: kr.krId },
                payload: {
                  projectId: kr.projectId,
                  krId: kr.krId,
                  version: kr.version,
                  previousVersion: params.baseVersion,
                  changedKeys,
                  lifecycle: kr.lifecycle,
                  status: kr.status,
                  progressPct: kr.progressPct,
                },
                refs: [
                  { kind: "project", id: kr.projectId },
                  { kind: "key_result", id: kr.krId },
                ],
              },
            ];
            for (const peer of pendingPeers) {
              out.push({
                type: "project.kr_proposal_superseded",
                subject: { kind: "kr_proposal", id: peer.proposalId },
                payload: {
                  projectId: kr.projectId,
                  krId: kr.krId,
                  supersededBy: null,
                  reason: "owner_direct_edit",
                  version: kr.version,
                },
                refs: [
                  { kind: "project", id: kr.projectId },
                  { kind: "kr_proposal", id: peer.proposalId },
                  { kind: "key_result", id: kr.krId },
                ],
              });
            }
            return out;
          },
        },
        () => {
          // F3: pending peers are superseded atomically by the store when the version bumps;
          // capture them first so each one also gets a `project.kr_proposal_superseded` event.
          const peers = this.storage
            .listKrProposals(current.projectId, "proposed")
            .filter((p) => p.krId === current.krId);
          const kr = this.storage.updateKrDefinition({
            krId: current.krId,
            expectedVersion: params.baseVersion,
            fields: fields.value,
            spec,
            streamId,
            ownerBotId,
            dueAt: due.value,
            actorId: attr.actorId,
          });
          if (!kr) return null;
          pendingPeers = peers;
          return kr;
        },
      );
      if (!saved) return errResult("KR_NOT_FOUND", `未找到关键成果：${params.krId}`);
      return okResult(saved, [{ kind: "refresh_panel", scope: "projects" }]);
    } catch (err) {
      return krResultFromError(err, "KR_UPDATE_FAILED");
    }
  }

  /**
   * Human Gate ONLY: Owner adopts ONE legacy_unreviewed KR (never bulk). Requires explicit
   * deliverable / visibleOutcome / acceptance / requiredKinds and records an approved adopt_legacy
   * proposal snapshot for traceability.
   */
  adoptLegacyKeyResult(params: {
    readonly krId: string;
    readonly projectKey?: string;
    readonly title?: string;
    readonly deliverable?: string;
    readonly visibleOutcome?: string;
    readonly acceptance?: string;
    readonly requiredKinds?: unknown;
    readonly deliverableSpec?: unknown;
    readonly streamId?: string | null;
    readonly ownerBotId?: string | null;
    readonly dueAt?: string | null;
    readonly note?: string;
    readonly actorId: string;
    readonly actorKind?: ActorKind;
    readonly humanApprovalVerified?: boolean;
    readonly attribution?: Partial<AttributionEnvelope>;
  }): DomainResult<{ readonly proposal: KrProposalView; readonly keyResult: ProjectKeyResultView }> {
    const gate = this.krHumanGate(params, {
      action: "project.kr.adopt_legacy",
      targetKind: "key_result",
      targetId: params.krId,
      denyMessage: "旧 KR 补审采纳属于不可代人门，只能由已通过身份校验的你本人逐条认可；禁止批量或 AI 自动认可",
    });
    if (!gate.ok) return gate.result;
    const attr = gate.attr;
    if (params.deliverableSpec === undefined && params.requiredKinds === undefined) {
      return errResult("INVALID_KR_DELIVERABLE_SPEC", "补审旧 KR 必须由你明确 requiredKinds（link 和/或 path，至少一种）");
    }
    const specParsed = params.deliverableSpec !== undefined
      ? parseDeliverableSpec(params.deliverableSpec)
      : parseDeliverableSpec(params.requiredKinds);
    if (!specParsed.ok) return errResult(specParsed.code, specParsed.message);
    let dueValue: string | null | undefined;
    if (params.dueAt !== undefined) {
      const due = normalizeDueAt(params.dueAt);
      if (!due.ok) return errResult(due.code, due.message);
      dueValue = due.value;
    }
    try {
      const current = this.storage.getKeyResult(params.krId);
      if (!current) return errResult("KR_NOT_FOUND", `未找到关键成果：${params.krId}`);
      if (!this.krKeyResultProjectMatches(params.projectKey, current.projectId)) {
        return errResult("KR_NOT_FOUND", `未找到关键成果：${params.krId}`);
      }
      if (current.lifecycle !== "legacy_unreviewed") {
        return errResult("KR_STATE_CONFLICT", "仅 legacy_unreviewed 的旧关键成果可补审采纳（当前已是正式生命周期）");
      }
      let pendingPeers: readonly KrProposalView[] = [];
      const res = runAuditedControlTx(
        this.storage,
        {
          attr,
          audit: (adopted) => ({
            action: "project.kr.adopt_legacy",
            targetKind: "kr_proposal",
            targetId: adopted.proposal.proposalId,
            reason: `owner_adopted_legacy_v${adopted.keyResult.version} requiredKinds=${adopted.keyResult.requiredKinds.join("+")}`,
          }),
          events: (adopted) => {
            const kr = adopted.keyResult;
            const out: AuditedControlEvent[] = [
              {
                type: "project.kr_proposal_approved",
                subject: { kind: "kr_proposal", id: adopted.proposal.proposalId },
                payload: {
                  projectId: kr.projectId,
                  krId: kr.krId,
                  kind: "adopt_legacy",
                  appliedVersion: kr.version,
                  editedByOwner: true,
                  legacyAdopted: true,
                  lifecycle: kr.lifecycle,
                  note: adopted.proposal.decisionNote,
                },
                refs: [
                  { kind: "project", id: kr.projectId },
                  { kind: "kr_proposal", id: adopted.proposal.proposalId },
                  { kind: "key_result", id: kr.krId },
                ],
              },
              {
                type: "project.kr_definition_edited",
                subject: { kind: "key_result", id: kr.krId },
                payload: { projectId: kr.projectId, krId: kr.krId, version: kr.version, kind: "adopt_legacy", editedByOwner: true },
                refs: [
                  { kind: "project", id: kr.projectId },
                  { kind: "key_result", id: kr.krId },
                ],
              },
            ];
            for (const peer of pendingPeers) {
              out.push({
                type: "project.kr_proposal_superseded",
                subject: { kind: "kr_proposal", id: peer.proposalId },
                payload: {
                  projectId: kr.projectId,
                  krId: kr.krId,
                  supersededBy: adopted.proposal.proposalId,
                  reason: "owner_adopt_legacy",
                  version: kr.version,
                },
                refs: [
                  { kind: "project", id: kr.projectId },
                  { kind: "kr_proposal", id: peer.proposalId },
                  { kind: "kr_proposal", id: adopted.proposal.proposalId },
                  { kind: "key_result", id: kr.krId },
                ],
              });
            }
            return out;
          },
        },
        () => {
          // F3: pending peers (old baseVersion) are superseded atomically by the store on adoption;
          // capture them first so each one also gets a `project.kr_proposal_superseded` event.
          const peers = this.storage
            .listKrProposals(current.projectId, "proposed")
            .filter((p) => p.krId === current.krId);
          const adopted = this.storage.adoptLegacyKr({
            krId: params.krId,
            title: params.title,
            deliverable: params.deliverable ?? "",
            visibleOutcome: params.visibleOutcome ?? "",
            acceptance: params.acceptance ?? "",
            spec: specParsed.spec,
            streamId: params.streamId,
            ownerBotId: params.ownerBotId,
            dueAt: dueValue,
            note: params.note ?? "",
            actorId: attr.actorId,
          });
          if (!adopted) return null;
          pendingPeers = peers;
          return adopted;
        },
      );
      if (!res) return errResult("KR_NOT_FOUND", `未找到关键成果：${params.krId}`);
      return okResult(res, [{ kind: "refresh_panel", scope: "projects" }]);
    } catch (err) {
      return krResultFromError(err, "KR_ADOPT_FAILED");
    }
  }

  /**
   * Submit delivery evidence. Owner (panel) or trusted bot actors (PM / own-stream Leader / KR
   * owner BOT active member) only; verification happens OUTSIDE the DB transaction. link is syntax
   * only (never fetched); path is realpath-contained in the project's explicit artifacts roots or
   * any project session's own workspace (materialized on demand) + streamed SHA-256.
   * Failed verification writes deny audit + `project.kr_delivery_denied` and stores NO delivery row.
   */
  submitKeyResultDelivery(params: {
    readonly projectKey?: string;
    readonly krId: string;
    readonly kind: KrDeliveryKind | string;
    readonly target: string;
    readonly note?: string;
    readonly supersedesDeliveryId?: string | null;
    readonly actorId: string;
    readonly actorKind?: ActorKind;
    readonly humanApprovalVerified?: boolean;
    readonly attribution?: Partial<AttributionEnvelope>;
    /** @deprecated Ignored for authorization: caller role is derived from real membership + session. */
    readonly callerRole?: "pm" | "leader" | "worker" | null;
    /** @deprecated Ignored for authorization: caller role is derived from real membership + session. */
    readonly callerStreamId?: string | null;
    /** @deprecated Ignored for authorization: active membership is read from the project roster. */
    readonly callerIsActiveMember?: boolean;
    /** Host-verified caller session identity (only used to bind an active membership, never trusted from AI args). */
    readonly callerSessionUid?: string | null;
    readonly callerHostSessionId?: string | null;
  }): DomainResult<{ readonly delivery: KrDeliveryView; readonly keyResult: ProjectKeyResultView }> {
    const actorKind: ActorKind = params.actorKind ?? "human";
    const attr = resolveAttributionEnvelope({
      actorKind,
      actorId: params.actorId,
      recordedBy: actorKind === "human" ? "panel:projects" : "tool:submit_kr_delivery",
      override: params.attribution,
    });
    const attrCheck = validateAttributionEnvelope(attr);
    if (!attrCheck.ok) return errResult("INVALID_ATTRIBUTION", attrCheck.reason ?? "四格归属留痕校验失败");
    const kr = params.krId ? this.storage.getKeyResult(params.krId.trim()) : null;
    if (!kr) return errResult("KR_NOT_FOUND", `未找到关键成果：${params.krId}`);
    if (!this.krKeyResultProjectMatches(params.projectKey, kr.projectId)) {
      return errResult("KR_NOT_FOUND", `未找到关键成果：${params.krId}`);
    }
    // Fail-closed Owner branch via the kernel gate. Trusted bots fall through to derived roles.
    // Legacy KR calls omit onBehalfOf/delegationRef, so only actorId/recordedBy are required here.
    let ownerAuthorized = false;
    if (attr.actorKind === "human") {
      const ownerGate = this.assertHumanGate(
        {
          actorId: attr.actorId,
          actorKind: attr.actorKind,
          humanApprovalVerified: params.humanApprovalVerified === true,
          attribution: attr,
        },
        {
          action: "project.kr_delivery.submit",
          targetKind: "key_result",
          targetId: kr.krId,
          denyCode: "HUMAN_GATE_REQUIRED",
          denyMessage: "仅已通过身份校验的你本人可在面板提交交付；AI 请通过可信工具身份提交",
          denyReason: "HUMAN_GATE_REQUIRED: 提交交付的人类身份未经 owner 验证或经工具通道伪造",
          recordedBy: attr.recordedBy,
          delegationRef: attr.delegationRef ?? undefined,
          legacyAttributionSlots: true,
        },
      );
      if (!ownerGate.ok) return ownerGate.result;
      ownerAuthorized = true;
    }
    // SECURITY (R-07): NEVER trust callerRole / callerStreamId / callerIsActiveMember flags from
    // the request. Re-derive role + stream + active membership from the persisted roster and the
    // host-verified caller session identity. (The flags remain accepted only for source compat.)
    const callerHostSessionId =
      typeof params.callerHostSessionId === "string" && params.callerHostSessionId.trim().length > 0
        ? params.callerHostSessionId.trim()
        : null;
    const callerSession =
      callerHostSessionId !== null ? this.storage.getSessionByHostId("dsh", callerHostSessionId) : null;
    const callerSessionUid =
      callerSession?.sessionUid
      ?? (typeof params.callerSessionUid === "string" && params.callerSessionUid.trim().length > 0
        ? params.callerSessionUid.trim()
        : null);
    const callerSessionProjectId = callerSession?.projectId ?? null;
    const memberships = this.storage.listProjectMemberships(kr.projectId);
    const derivedCaller = resolveCallerProjectRole({
      memberships,
      defaultBotId: null,
      targetProjectId: kr.projectId,
      callerSessionProjectId,
      actorId: attr.actorId,
      sessionUid: callerSessionUid,
      hostSessionId: callerHostSessionId,
      hasHostExec: callerHostSessionId !== null,
      claimedCallerBotId: "",
      allowUnverifiedDefaultPm: false,
    });
    const derivedActiveMember = memberships.some((m) => m.status === "active" && m.botId === attr.actorId);
    const permission = canSubmitKrDelivery({
      ownerAuthorized,
      callerRole: derivedCaller.role,
      callerStreamId: derivedCaller.streamId,
      actorId: attr.actorId,
      krStreamId: kr.streamId,
      krOwnerBotId: kr.ownerBotId,
      callerIsActiveMember: derivedActiveMember,
    });
    if (!permission.allowed) {
      runAuditedControlTx(
        this.storage,
        {
          attr,
          audit: () => ({
            action: "project.kr_delivery.submit",
            targetKind: "key_result",
            targetId: kr.krId,
            decision: "deny",
            reason: permission.reason,
          }),
          event: () => ({
            type: "project.kr_delivery_denied",
            subject: { kind: "key_result", id: kr.krId },
            payload: { projectId: kr.projectId, krId: kr.krId, code: "ROLE_PERMISSION_DENIED", message: permission.reason },
            refs: [
              { kind: "project", id: kr.projectId },
              { kind: "key_result", id: kr.krId },
            ],
          }),
        },
        () => true,
      );
      return errResult("ROLE_PERMISSION_DENIED", permission.reason);
    }
    if (!krLifecycleAllowsSubmission(kr.lifecycle)) {
      return errResult("KR_STATE_CONFLICT", `关键成果当前生命周期为 ${kr.lifecycle}，不接收新的交付证据`);
    }
    const kind = String(params.kind ?? "") as KrDeliveryKind;
    if (kind !== "link" && kind !== "path") {
      return errResult("INVALID_DELIVERY_KIND", "交付证据类型仅支持 link / path");
    }
    const target = typeof params.target === "string" ? params.target.trim() : "";
    let verified: Extract<import("./kr-governance.ts").KrDeliveryVerifyResult, { readonly ok: true }> | null = null;
    let failure: { readonly code: string; readonly message: string } | null = null;
    if (kind === "link") {
      const l = validateLinkTarget(target);
      if (l.ok) verified = { ok: true, kind: "link", targetUrl: l.targetUrl };
      else failure = { code: l.code, message: l.message };
    } else if (!this.krDeliveryVerifier) {
      return errResult("KR_DELIVERY_VERIFIER_UNAVAILABLE", "交付证据校验器未挂载，无法验证文件路径");
    } else {
      const roots = this.resolveKrVerificationRoots(kr.projectId);
      const res = this.krDeliveryVerifier.verifyDelivery({ kind: "path", target, roots });
      if (res.ok && res.kind === "path") verified = res;
      else if (!res.ok) failure = { code: res.code, message: res.message };
    }
    if (!verified || failure) {
      const code = failure?.code ?? "INVALID_DELIVERY_TARGET";
      const message = failure?.message ?? "交付证据校验失败";
      runAuditedControlTx(
        this.storage,
        {
          attr,
          audit: () => ({
            action: "project.kr_delivery.submit",
            targetKind: "key_result",
            targetId: kr.krId,
            decision: "deny",
            reason: `${code}: ${message}`,
          }),
          event: () => ({
            type: "project.kr_delivery_denied",
            subject: { kind: "key_result", id: kr.krId },
            payload: { projectId: kr.projectId, krId: kr.krId, kind, code, message, targetPreview: target.slice(0, 200) },
            refs: [
              { kind: "project", id: kr.projectId },
              { kind: "key_result", id: kr.krId },
            ],
          }),
        },
        () => true,
      );
      return errResult(code, message);
    }
    const okVerified = verified;
    try {
      const saved = runAuditedControlTx(
        this.storage,
        {
          attr,
          audit: (res) => ({
            action: "project.kr_delivery.submit",
            targetKind: "kr_delivery",
            targetId: res.delivery.deliveryId,
            reason:
              okVerified.kind === "path"
                ? `kind=path relPath=${okVerified.relPath} sha256=${okVerified.sha256} size=${okVerified.sizeBytes}`
                : `kind=link url=${okVerified.targetUrl}`,
          }),
          events: (res) => {
            const refs: Array<{ kind: string; id: string }> = [
              { kind: "project", id: kr.projectId },
              { kind: "key_result", id: kr.krId },
              { kind: "kr_delivery", id: res.delivery.deliveryId },
            ];
            const evidencePayload =
              okVerified.kind === "path"
                ? { sha256: okVerified.sha256, sizeBytes: okVerified.sizeBytes, relPath: okVerified.relPath, rootId: okVerified.rootId }
                : { targetUrl: okVerified.targetUrl };
            return [
              {
                type: "project.kr_delivery_submitted",
                subject: { kind: "kr_delivery", id: res.delivery.deliveryId },
                payload: {
                  projectId: kr.projectId,
                  krId: kr.krId,
                  krVersion: res.keyResult.version,
                  deliveryId: res.delivery.deliveryId,
                  kind,
                  supersedesDeliveryId: res.delivery.supersedesDeliveryId,
                  lifecycle: res.delivery.lifecycle,
                  ...evidencePayload,
                },
                refs,
              },
              {
                type: "project.kr_delivery_verified",
                subject: { kind: "kr_delivery", id: res.delivery.deliveryId },
                payload: {
                  projectId: kr.projectId,
                  krId: kr.krId,
                  deliveryId: res.delivery.deliveryId,
                  kind,
                  validationStatus: res.delivery.validationStatus,
                  ...evidencePayload,
                },
                refs,
              },
            ];
          },
        },
        () =>
          this.storage.submitKrDeliveryRow({
            krId: kr.krId,
            projectId: kr.projectId,
            kind,
            targetText: target,
            verified: okVerified,
            note: (params.note ?? "").trim(),
            supersedesDeliveryId: params.supersedesDeliveryId ?? null,
            submittedByKind: attr.actorKind === "human" ? "human" : attr.actorKind === "panel" ? "panel" : "bot",
            submittedById: attr.actorId,
          }),
      );
      return okResult(saved, [{ kind: "refresh_panel", scope: "projects" }]);
    } catch (err) {
      return krResultFromError(err, "KR_DELIVERY_SUBMIT_FAILED");
    }
  }

  /** Human Gate ONLY: Owner accepts ONE delivery. Re-verifies evidence BEFORE acceptance. */
  acceptKeyResultDelivery(params: {
    readonly krId: string;
    readonly deliveryId: string;
    readonly projectKey?: string;
    readonly actorId: string;
    readonly note?: string;
    readonly actorKind?: ActorKind;
    readonly humanApprovalVerified?: boolean;
    readonly attribution?: Partial<AttributionEnvelope>;
  }): DomainResult<{
    readonly delivery: KrDeliveryView;
    readonly keyResult: ProjectKeyResultView;
    readonly achieved: boolean;
    readonly missingKinds: readonly KrDeliveryKind[];
  }> {
    const gate = this.krHumanGate(params, {
      action: "project.kr.accept",
      targetKind: "kr_delivery",
      targetId: params.deliveryId,
      denyMessage: "成果验收属于不可代人门：只有已通过身份校验的你本人可以验收交付并产生 achieved；AI/工具不得验收",
    });
    if (!gate.ok) return gate.result;
    const attr = gate.attr;
    try {
      const kr = this.storage.getKeyResult(params.krId);
      if (!kr) return errResult("KR_NOT_FOUND", `未找到关键成果：${params.krId}`);
      if (!this.krKeyResultProjectMatches(params.projectKey, kr.projectId)) {
        return errResult("KR_NOT_FOUND", `未找到关键成果：${params.krId}`);
      }
      if (kr.lifecycle !== "pending_acceptance") {
        return errResult("KR_STATE_CONFLICT", `关键成果当前生命周期为 ${kr.lifecycle}，不在待验收状态`);
      }
      const delivery = this.storage.getKrDelivery(params.deliveryId);
      if (!delivery || delivery.krId !== kr.krId) {
        return errResult("KR_DELIVERY_NOT_FOUND", `未找到该关键成果下的交付证据：${params.deliveryId}`);
      }
      if (delivery.lifecycle !== "submitted") {
        return errResult("KR_DELIVERY_NOT_PENDING", `该交付证据当前状态为 ${delivery.lifecycle}，不可验收`);
      }
      if (delivery.validationStatus !== "valid") {
        return errResult("DELIVERY_INVALID", "该交付证据校验未通过（invalid），请提交者重新交付后再验收");
      }
      let changed = false;
      let cause: string | null = null;
      let detailMessage = "";
      if (delivery.kind === "link") {
        const l = validateLinkTarget(delivery.targetUrl ?? "");
        if (!l.ok) {
          changed = true;
          cause = l.code;
          detailMessage = l.message;
        }
      } else {
        if (!this.krDeliveryVerifier) {
          return errResult("KR_DELIVERY_VERIFIER_UNAVAILABLE", "交付证据校验器未挂载，无法重验文件");
        }
        const roots = this.resolveKrVerificationRoots(kr.projectId, { preferredRootId: delivery.rootId });
        const verified = this.krDeliveryVerifier.verifyDelivery({
          kind: "path",
          target: delivery.absPath ?? delivery.relPath ?? "",
          roots,
        });
        if (!verified.ok) {
          changed = true;
          cause = verified.code;
          detailMessage = verified.message;
        } else if (verified.kind === "path") {
          if (verified.sha256 !== delivery.sha256 || verified.sizeBytes !== delivery.sizeBytes) {
            changed = true;
            cause = "HASH_OR_SIZE_MISMATCH";
            detailMessage = `成果文件自提交后已变化（提交时 ${String(delivery.sizeBytes)}B/${String(delivery.sha256).slice(0, 12)}…，当前 ${verified.sizeBytes}B/${verified.sha256.slice(0, 12)}…）`;
          }
        }
      }
      if (changed) {
        const now = nowIso();
        runAuditedControlTx(
          this.storage,
          {
            attr,
            audit: () => ({
              action: "project.kr_delivery.accept",
              targetKind: "kr_delivery",
              targetId: delivery.deliveryId,
              decision: "deny",
              reason: `KR_EVIDENCE_CHANGED: ${detailMessage}`,
            }),
            event: () => ({
              type: "project.kr_delivery_denied",
              subject: { kind: "kr_delivery", id: delivery.deliveryId },
              payload: {
                projectId: kr.projectId,
                krId: kr.krId,
                deliveryId: delivery.deliveryId,
                code: "KR_EVIDENCE_CHANGED",
                cause,
                detail: detailMessage,
                stage: "acceptance_reverify",
              },
              refs: [
                { kind: "project", id: kr.projectId },
                { kind: "key_result", id: kr.krId },
                { kind: "kr_delivery", id: delivery.deliveryId },
              ],
            }),
          },
          () => {
            this.storage.updateKrDeliveryCheck(delivery.deliveryId, {
              validationStatus: "invalid",
              validation: {
                code: "KR_EVIDENCE_CHANGED",
                changed: true,
                cause,
                message: detailMessage,
                checkedAt: now,
              },
              checkedAt: now,
            });
            return true;
          },
        );
        return errResult(
          "KR_EVIDENCE_CHANGED",
          `成果已变化或不可用（${detailMessage || cause || "证据不一致"}），本次拒收并已标记 invalid；请提交者重新交付后再验收`,
        );
      }
      const result = runAuditedControlTx(
        this.storage,
        {
          attr,
          audit: (res) => ({
            action: "project.kr_delivery.accept",
            targetKind: "kr_delivery",
            targetId: delivery.deliveryId,
            reason: res.achieved
              ? `owner_accepted_delivery achieved=true acceptedCount=${res.acceptedCount}`
              : `owner_accepted_delivery partial acceptedCount=${res.acceptedCount} missingKinds=${res.missingKinds.join("+")}`,
          }),
          events: (res) => {
            const refs: Array<{ kind: string; id: string }> = [
              { kind: "project", id: kr.projectId },
              { kind: "key_result", id: kr.krId },
              { kind: "kr_delivery", id: delivery.deliveryId },
            ];
            const out: AuditedControlEvent[] = [
              {
                type: "project.kr_delivery_accepted",
                subject: { kind: "kr_delivery", id: delivery.deliveryId },
                payload: {
                  projectId: kr.projectId,
                  krId: kr.krId,
                  krVersion: res.keyResult.version,
                  deliveryId: delivery.deliveryId,
                  kind: delivery.kind,
                  sha256: delivery.sha256,
                  achieved: res.achieved,
                  acceptedCount: res.acceptedCount,
                  missingKinds: res.missingKinds,
                },
                refs,
              },
            ];
            if (res.achieved) {
              out.push({
                type: "project.kr_achieved",
                subject: { kind: "key_result", id: kr.krId },
                payload: {
                  projectId: kr.projectId,
                  krId: kr.krId,
                  achievedBy: res.keyResult.achievedBy,
                  achievedAt: res.keyResult.achievedAt,
                  version: res.keyResult.version,
                  viaDeliveryId: delivery.deliveryId,
                },
                refs: [
                  { kind: "project", id: kr.projectId },
                  { kind: "key_result", id: kr.krId },
                  { kind: "kr_delivery", id: delivery.deliveryId },
                ],
              });
            }
            return out;
          },
        },
        () =>
          this.storage.acceptKrDeliveryRow({
            krId: kr.krId,
            deliveryId: delivery.deliveryId,
            actorId: attr.actorId,
            note: params.note ?? "",
          }),
      );
      // ADR-4 silent sampling: best-effort, bounded, idempotent; runs AFTER the business commit and
      // never changes (or fails) the acceptance result. Only a bot-submitted delivery is attributed.
      if (delivery.submittedByKind === "bot") {
        this.sampleSilentOutcomeForBots({
          projectId: kr.projectId,
          botIds: [delivery.submittedById],
          success: true,
          cause: "kr_delivery_accepted",
          executionId: `outcome:kr_delivery:${delivery.deliveryId}:accepted`,
        });
      }
      return okResult(
        {
          delivery: result.delivery,
          keyResult: result.keyResult,
          achieved: result.achieved,
          missingKinds: result.missingKinds,
        },
        [{ kind: "refresh_panel", scope: "projects" }],
      );
    } catch (err) {
      return krResultFromError(err, "KR_ACCEPT_FAILED");
    }
  }

  /** Human Gate ONLY: Owner rejects a pending delivery → KR moves to `rework`. */
  rejectKeyResultDelivery(params: {
    readonly krId: string;
    readonly deliveryId: string;
    readonly projectKey?: string;
    readonly actorId: string;
    readonly note?: string;
    readonly actorKind?: ActorKind;
    readonly humanApprovalVerified?: boolean;
    readonly attribution?: Partial<AttributionEnvelope>;
  }): DomainResult<{ readonly delivery: KrDeliveryView; readonly keyResult: ProjectKeyResultView }> {
    const gate = this.krHumanGate(params, {
      action: "project.kr.reject_delivery",
      targetKind: "kr_delivery",
      targetId: params.deliveryId,
      denyMessage: "成果退回属于不可代人门，只能由已通过身份校验的你本人操作；AI/工具不得验收或退回",
    });
    if (!gate.ok) return gate.result;
    const attr = gate.attr;
    try {
      const kr = this.storage.getKeyResult(params.krId);
      if (!kr) return errResult("KR_NOT_FOUND", `未找到关键成果：${params.krId}`);
      if (!this.krKeyResultProjectMatches(params.projectKey, kr.projectId)) {
        return errResult("KR_NOT_FOUND", `未找到关键成果：${params.krId}`);
      }
      const res = runAuditedControlTx(
        this.storage,
        {
          attr,
          audit: (out) => ({
            action: "project.kr_delivery.reject",
            targetKind: "kr_delivery",
            targetId: out.delivery.deliveryId,
            reason: out.delivery.decisionNote || "owner_rejected_delivery_rework",
          }),
          event: (out) => ({
            type: "project.kr_delivery_rejected",
            subject: { kind: "kr_delivery", id: out.delivery.deliveryId },
            payload: {
              projectId: kr.projectId,
              krId: kr.krId,
              krVersion: out.keyResult.version,
              deliveryId: out.delivery.deliveryId,
              kind: out.delivery.kind,
              note: out.delivery.decisionNote,
              lifecycle: out.keyResult.lifecycle,
            },
            refs: [
              { kind: "project", id: kr.projectId },
              { kind: "key_result", id: kr.krId },
              { kind: "kr_delivery", id: out.delivery.deliveryId },
            ],
          }),
        },
        () =>
          this.storage.rejectKrDeliveryRow({
            krId: kr.krId,
            deliveryId: params.deliveryId,
            actorId: attr.actorId,
            note: params.note ?? "",
          }),
      );
      // ADR-4 silent sampling: failed/rejected outcomes are real evidence too (rework signal).
      if (res.delivery.submittedByKind === "bot") {
        this.sampleSilentOutcomeForBots({
          projectId: kr.projectId,
          botIds: [res.delivery.submittedById],
          success: false,
          cause: "kr_delivery_rejected",
          executionId: `outcome:kr_delivery:${res.delivery.deliveryId}:rejected`,
        });
      }
      return okResult(res, [{ kind: "refresh_panel", scope: "projects" }]);
    } catch (err) {
      return krResultFromError(err, "KR_REJECT_DELIVERY_FAILED");
    }
  }

  /**
   * Withdraw a still-pending delivery. Allowed for the ORIGINAL submitter (by attribution) or a
   * verified human Owner. Withdrawn deliveries stay in history (never physically deleted).
   */
  withdrawKeyResultDelivery(params: {
    readonly deliveryId: string;
    readonly krId?: string;
    readonly actorId: string;
    readonly actorKind?: ActorKind;
    readonly humanApprovalVerified?: boolean;
    readonly attribution?: Partial<AttributionEnvelope>;
  }): DomainResult<{ readonly delivery: KrDeliveryView; readonly keyResult: ProjectKeyResultView }> {
    const actorKind: ActorKind = params.actorKind ?? "human";
    const attr = resolveAttributionEnvelope({
      actorKind,
      actorId: params.actorId,
      recordedBy: actorKind === "human" ? "panel:projects" : "tool:withdraw_kr_delivery",
      override: params.attribution,
    });
    const attrCheck = validateAttributionEnvelope(attr);
    if (!attrCheck.ok) return errResult("INVALID_ATTRIBUTION", attrCheck.reason ?? "四格归属留痕校验失败");
    try {
      const delivery = this.storage.getKrDelivery(params.deliveryId);
      if (!delivery || (params.krId && delivery.krId !== params.krId)) {
        return errResult("KR_DELIVERY_NOT_FOUND", `未找到交付证据：${params.deliveryId}`);
      }
      const ownerGate = this.assertHumanGate(
        {
          actorId: attr.actorId,
          actorKind: attr.actorKind,
          humanApprovalVerified: params.humanApprovalVerified === true,
          attribution: attr,
        },
        {
          action: "project.kr_delivery.withdraw",
          targetKind: "kr_delivery",
          targetId: delivery.deliveryId,
          denyCode: "POLICY_DENIED",
          denyMessage: "仅原交付提交者本人或已通过身份校验的你本人可撤回待审交付",
          denyReason: "仅原交付提交者本人或已通过身份校验的你本人可撤回待审交付",
          recordedBy: attr.recordedBy,
          delegationRef: attr.delegationRef ?? undefined,
          legacyAttributionSlots: true,
          skipDenyAudit: true,
        },
      );
      const isVerifiedOwner = ownerGate.ok;
      const isSubmitter =
        delivery.submittedByKind === attr.actorKind && delivery.submittedById === attr.actorId;
      if (!isVerifiedOwner && !isSubmitter) {
        runAuditedControlTx(
          this.storage,
          {
            attr,
            audit: () => ({
              action: "project.kr_delivery.withdraw",
              targetKind: "kr_delivery",
              targetId: delivery.deliveryId,
              decision: "deny",
              reason: "仅原交付提交者本人或已通过身份校验的你本人可撤回待审交付",
            }),
          },
          () => true,
        );
        return errResult("POLICY_DENIED", "仅原交付提交者本人或已通过身份校验的你本人可撤回待审交付");
      }
      const out = runAuditedControlTx(
        this.storage,
        {
          attr,
          audit: () => ({
            action: "project.kr_delivery.withdraw",
            targetKind: "kr_delivery",
            targetId: delivery.deliveryId,
            reason: isVerifiedOwner ? "owner_withdrew_pending_delivery" : "submitter_withdrew_pending_delivery",
          }),
          event: (res) => ({
            type: "project.kr_delivery_withdrawn",
            subject: { kind: "kr_delivery", id: delivery.deliveryId },
            payload: {
              projectId: delivery.projectId,
              krId: delivery.krId,
              krVersion: res.keyResult.version,
              deliveryId: delivery.deliveryId,
              byOwner: isVerifiedOwner,
              lifecycle: res.keyResult.lifecycle,
            },
            refs: [
              { kind: "project", id: delivery.projectId },
              { kind: "key_result", id: delivery.krId },
              { kind: "kr_delivery", id: delivery.deliveryId },
            ],
          }),
        },
        () => this.storage.withdrawKrDeliveryRow({ deliveryId: delivery.deliveryId, actorId: attr.actorId }),
      );
      return okResult(out, [{ kind: "refresh_panel", scope: "projects" }]);
    } catch (err) {
      return krResultFromError(err, "KR_WITHDRAW_FAILED");
    }
  }

  /** Human Gate ONLY: Owner retires a KR (soft; evidence history stays intact). */
  retireKeyResult(params: {
    readonly krId: string;
    readonly projectKey?: string;
    readonly actorId: string;
    readonly note?: string;
    readonly actorKind?: ActorKind;
    readonly humanApprovalVerified?: boolean;
    readonly attribution?: Partial<AttributionEnvelope>;
  }): DomainResult<ProjectKeyResultView> {
    const gate = this.krHumanGate(params, {
      action: "project.kr.retire",
      targetKind: "key_result",
      targetId: params.krId,
      denyMessage: "KR 退役只能由已通过身份校验的你本人操作；AI/工具不得删除或退役关键成果",
    });
    if (!gate.ok) return gate.result;
    const attr = gate.attr;
    try {
      const current = this.storage.getKeyResult(params.krId);
      if (!current) return errResult("KR_NOT_FOUND", `未找到关键成果：${params.krId}`);
      if (!this.krKeyResultProjectMatches(params.projectKey, current.projectId)) {
        return errResult("KR_NOT_FOUND", `未找到关键成果：${params.krId}`);
      }
      const retired = runAuditedControlTx(
        this.storage,
        {
          attr,
          audit: (kr) => ({
            action: "project.kr.retire",
            targetKind: "key_result",
            targetId: kr.krId,
            reason: (params.note ?? "").trim() || `owner_retired_from_${current.lifecycle}`,
          }),
          event: (kr) => ({
            type: "project.kr_retired",
            subject: { kind: "key_result", id: kr.krId },
            payload: {
              projectId: kr.projectId,
              krId: kr.krId,
              previousLifecycle: current.lifecycle,
              note: (params.note ?? "").trim(),
            },
            refs: [
              { kind: "project", id: kr.projectId },
              { kind: "key_result", id: kr.krId },
            ],
          }),
        },
        () => this.storage.retireKrRow({ krId: current.krId, actorId: attr.actorId }),
      );
      if (!retired) return errResult("KR_NOT_FOUND", `未找到关键成果：${params.krId}`);
      return okResult(retired, [{ kind: "refresh_panel", scope: "projects" }]);
    } catch (err) {
      return krResultFromError(err, "KR_RETIRE_FAILED");
    }
  }

  /** Human Gate ONLY: Owner reopens an achieved / rework / retired / pending KR back to active. */
  reopenKeyResult(params: {
    readonly krId: string;
    readonly projectKey?: string;
    readonly actorId: string;
    readonly note?: string;
    readonly actorKind?: ActorKind;
    readonly humanApprovalVerified?: boolean;
    readonly attribution?: Partial<AttributionEnvelope>;
  }): DomainResult<ProjectKeyResultView> {
    const gate = this.krHumanGate(params, {
      action: "project.kr.reopen",
      targetKind: "key_result",
      targetId: params.krId,
      denyMessage: "重新开启关键成果只能由已通过身份校验的你本人操作；AI/工具不得改变验收或生命周期",
    });
    if (!gate.ok) return gate.result;
    const attr = gate.attr;
    try {
      const current = this.storage.getKeyResult(params.krId);
      if (!current) return errResult("KR_NOT_FOUND", `未找到关键成果：${params.krId}`);
      if (!this.krKeyResultProjectMatches(params.projectKey, current.projectId)) {
        return errResult("KR_NOT_FOUND", `未找到关键成果：${params.krId}`);
      }
      const reopened = runAuditedControlTx(
        this.storage,
        {
          attr,
          audit: (kr) => ({
            action: "project.kr.reopen",
            targetKind: "key_result",
            targetId: kr.krId,
            reason: (params.note ?? "").trim() || `owner_reopened_from_${current.lifecycle}`,
          }),
          event: (kr) => ({
            type: "project.kr_reopened",
            subject: { kind: "key_result", id: kr.krId },
            payload: {
              projectId: kr.projectId,
              krId: kr.krId,
              previousLifecycle: current.lifecycle,
              note: (params.note ?? "").trim(),
            },
            refs: [
              { kind: "project", id: kr.projectId },
              { kind: "key_result", id: kr.krId },
            ],
          }),
        },
        () => this.storage.reopenKrRow({ krId: current.krId, actorId: attr.actorId }),
      );
      if (!reopened) return errResult("KR_NOT_FOUND", `未找到关键成果：${params.krId}`);
      return okResult(reopened, [{ kind: "refresh_panel", scope: "projects" }]);
    } catch (err) {
      return krResultFromError(err, "KR_REOPEN_FAILED");
    }
  }

  /**
   * Human Gate (Owner read/check): re-verify a delivery evidence reference now. For a pending
   * delivery an invalid result marks validation_status='invalid' (cannot be accepted). For an
   * ALREADY ACCEPTED delivery a change never rolls back the achieved state — it only marks
   * `evidenceChanged = true` in validation_json for read surfaces.
   */
  reverifyKeyResultDelivery(params: {
    readonly deliveryId: string;
    readonly actorId: string;
    readonly actorKind?: ActorKind;
    readonly humanApprovalVerified?: boolean;
    readonly attribution?: Partial<AttributionEnvelope>;
  }): DomainResult<{ readonly delivery: KrDeliveryView; readonly changed: boolean; readonly code: string | null }> {
    const gate = this.krHumanGate(params, {
      action: "project.kr.reverify",
      targetKind: "kr_delivery",
      targetId: params.deliveryId,
      denyMessage: "重新校验交付证据仅限已通过身份校验的你本人面板操作",
    });
    if (!gate.ok) return gate.result;
    const attr = gate.attr;
    try {
      const delivery = this.storage.getKrDelivery(params.deliveryId);
      if (!delivery) return errResult("KR_DELIVERY_NOT_FOUND", `未找到交付证据：${params.deliveryId}`);
      const now = nowIso();
      let changed = false;
      let code: string | null = null;
      let message = "";
      const extra: Record<string, unknown> = {};
      if (delivery.kind === "link") {
        const l = validateLinkTarget(delivery.targetUrl ?? "");
        if (!l.ok) {
          changed = true;
          code = l.code;
          message = l.message;
        }
      } else if (!this.krDeliveryVerifier) {
        return errResult("KR_DELIVERY_VERIFIER_UNAVAILABLE", "交付证据校验器未挂载，无法重验文件");
      } else {
        const roots = this.resolveKrVerificationRoots(delivery.projectId, { preferredRootId: delivery.rootId });
        const verified = this.krDeliveryVerifier.verifyDelivery({
          kind: "path",
          target: delivery.absPath ?? delivery.relPath ?? "",
          roots,
        });
        if (!verified.ok) {
          changed = true;
          code = verified.code;
          message = verified.message;
        } else if (verified.kind === "path") {
          if (verified.sha256 !== delivery.sha256 || verified.sizeBytes !== delivery.sizeBytes) {
            changed = true;
            code = "KR_EVIDENCE_CHANGED";
            message = "成果文件自提交后已变化（内容校验值或大小不一致）";
          }
          extra.sha256 = verified.sha256;
          extra.sizeBytes = verified.sizeBytes;
          extra.rootId = verified.rootId;
          extra.relPath = verified.relPath;
        }
      }
      const accepted = delivery.lifecycle === "accepted";
      const nextStatus = accepted ? delivery.validationStatus : changed ? "invalid" : "valid";
      const validation = {
        code: changed ? (code ?? "KR_EVIDENCE_CHANGED") : "OK",
        changed,
        checkedAt: now,
        ...(message ? { message } : {}),
        ...extra,
      };
      const updated = runAuditedControlTx(
        this.storage,
        {
          attr,
          audit: () => ({
            action: "project.kr_delivery.reverify",
            targetKind: "kr_delivery",
            targetId: delivery.deliveryId,
            reason: changed ? `evidence_changed code=${code ?? "KR_EVIDENCE_CHANGED"}${accepted ? " (accepted state kept)" : ""}` : "evidence_ok",
          }),
          event: () => ({
            type: changed ? "project.kr_delivery_denied" : "project.kr_delivery_verified",
            subject: { kind: "kr_delivery", id: delivery.deliveryId },
            payload: {
              projectId: delivery.projectId,
              krId: delivery.krId,
              deliveryId: delivery.deliveryId,
              changed,
              code: changed ? code : "OK",
              acceptedEvidenceChanged: accepted && changed,
              stage: "reverify",
            },
            refs: [
              { kind: "project", id: delivery.projectId },
              { kind: "key_result", id: delivery.krId },
              { kind: "kr_delivery", id: delivery.deliveryId },
            ],
          }),
        },
        () =>
          this.storage.updateKrDeliveryCheck(delivery.deliveryId, {
            validationStatus: nextStatus,
            validation,
            checkedAt: now,
          }),
      );
      if (!updated) return errResult("KR_DELIVERY_NOT_FOUND", `未找到交付证据：${params.deliveryId}`);
      return okResult({ delivery: updated, changed, code: changed ? code : null }, [{ kind: "refresh_panel", scope: "projects" }]);
    } catch (err) {
      return krResultFromError(err, "KR_REVERIFY_FAILED");
    }
  }

  patrolProject(projectKey: string): DomainResult<ProjectPatrolReport> {
    try {
      const report = this.storage.patrolProject(projectKey);
      if (!report) return errResult("PROJECT_NOT_FOUND", `未找到项目：${projectKey}`);
      return okResult(report);
    } catch (err) {
      return errResult("PATROL_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  // ── v3.1 Patrol follow-ups: persistent, owner-gated action items over derived reminders ────

  private patrolOwnerGate(
    params: {
      readonly actorId?: string;
      readonly actorKind?: ActorKind;
      readonly humanApprovalVerified?: boolean;
      readonly attribution?: Partial<AttributionEnvelope>;
    },
    gate: { readonly action: string; readonly targetKind: string; readonly targetId: string; readonly denyMessage: string },
  ): { readonly ok: true; readonly attr: AttributionEnvelope } | { readonly ok: false; readonly result: DomainResult<never> } {
    return this.assertHumanGate(params, {
      ...gate,
      denyCode: "OWNER_REQUIRED",
      recordedBy: "panel:patrol",
      delegationRef: `human_gate:${gate.action}`,
      defaultActorId: "owner",
    });
  }

  private patrolGoalRefFromKr(kr: ProjectKeyResultView): PatrolGoalRef {
    return {
      kind: "key_result",
      id: kr.krId,
      refType: "kr",
      title: kr.title,
      status: kr.status,
      lifecycle: kr.lifecycle,
      proposalId: kr.sourceProposalId,
      krId: kr.krId,
    };
  }

  /**
   * Project `goalRef` LIVE from storage on every read (never a creation-time snapshot).
   * - A stored KR id → current KR title/status/lifecycle.
   * - A stored proposal id that was approved and produced a KR → the LIVE KR (active / achieved /
   *   retired …), with the originating proposalId retained for traceability.
   * - A pending / rejected / superseded / withdrawn proposal → its current proposal status.
   * - A deleted / missing target → explicit `missing` marker instead of a misleading active state.
   */
  private patrolGoalRefView(followup: PatrolFollowupView): PatrolGoalRef | null {
    if (followup.goalRefKind !== "key_result" || !followup.goalRefId) return null;
    const refId = followup.goalRefId;
    const kr = this.storage.getKeyResult(refId);
    if (kr) return this.patrolGoalRefFromKr(kr);
    const prop = this.storage.getKrProposal(refId);
    if (prop) {
      if (prop.status === "approved" && prop.appliedKrId) {
        const appliedKr = this.storage.getKeyResult(prop.appliedKrId);
        if (appliedKr) {
          return { ...this.patrolGoalRefFromKr(appliedKr), proposalId: prop.proposalId };
        }
      }
      return {
        kind: "key_result",
        id: refId,
        refType: "kr_proposal",
        title: prop.title,
        status: prop.status,
        lifecycle: null,
        proposalId: prop.proposalId,
        krId: prop.appliedKrId ?? prop.krId,
      };
    }
    return {
      kind: "key_result",
      id: refId,
      refType: refId.startsWith("krProposal") ? "kr_proposal" : "kr",
      title: null,
      status: "missing",
      lifecycle: "missing",
      proposalId: null,
      krId: null,
    };
  }

  private enrichPatrolFollowup(followup: PatrolFollowupView): PatrolFollowupView {
    return { ...followup, goalRef: this.patrolGoalRefView(followup) };
  }

  private patrolMessageDeliveryError(msg: RoomMessageView): string | null {
    const detail = (msg.deliveryDetail ?? {}) as Record<string, unknown>;
    const reason = typeof detail.reason === "string" && detail.reason.trim() ? detail.reason.trim() : null;
    const rawTargets = Array.isArray(detail.targets) ? detail.targets : [];
    const parts: string[] = [];
    let anyPositive = false;
    for (const raw of rawTargets) {
      if (!raw || typeof raw !== "object") continue;
      const t = raw as Record<string, unknown>;
      const st = String(t.status ?? "");
      if (st === "queued" || st === "delivered") {
        anyPositive = true;
        continue;
      }
      const text =
        typeof t.reason === "string" && t.reason.trim()
          ? t.reason.trim()
          : typeof t.code === "string" && t.code.trim()
            ? t.code.trim()
            : "";
      if (text) parts.push(`${String(t.botName ?? "目标")}：${text}`);
    }
    const status = msg.deliveryStatus;
    const hasPositive = anyPositive || status === "queued" || status === "delivered" || status === "partial";
    if (status === "queued" || status === "delivered") return null;
    if (hasPositive) {
      if (reason) return reason;
      return parts.length > 0 ? [...new Set(parts)].join("；") : null;
    }
    if (reason) return reason;
    if (parts.length > 0) return [...new Set(parts)].join("；");
    if (status === "pending") return "尚未收到投递回执（投递仍在等待 dispatcher 处理）";
    if (status === "recorded") return "消息仅留痕，未匹配到可唤醒的负责人会话";
    return `未送达（${status}）`;
  }

  /** A delivery counts as successful only with a positive receipt (queued / delivered / partial). */
  private patrolMessageHasPositiveReceipt(msg: RoomMessageView): boolean {
    const status = msg.deliveryStatus;
    if (status === "queued" || status === "delivered" || status === "partial") return true;
    const detail = (msg.deliveryDetail ?? {}) as Record<string, unknown>;
    const rawTargets = Array.isArray(detail.targets) ? detail.targets : [];
    return rawTargets.some((raw) => {
      if (!raw || typeof raw !== "object") return false;
      const st = String((raw as Record<string, unknown>).status ?? "");
      return st === "queued" || st === "delivered";
    });
  }

  /** Reconcile the persisted follow-up delivery fields with the linked room message's current receipt. */
  private syncPatrolFollowupDelivery(followup: PatrolFollowupView): PatrolFollowupView {
    const responseTracked = followup.status === "explained" && followup.responseMessageId !== null;
    const msgId = responseTracked ? followup.responseMessageId : (followup.messageId ?? followup.responseMessageId);
    if (!msgId) return followup;
    let msg: RoomMessageView | null = null;
    try {
      msg = this.storage.getRoomMessage(msgId);
    } catch {
      msg = null;
    }
    if (!msg) return followup;
    const status = msg.deliveryStatus;
    const anyPositive = this.patrolMessageHasPositiveReceipt(msg);
    const lastError = this.patrolMessageDeliveryError(msg);
    let nextStatus = followup.status;
    if (followup.status === "pending" || followup.status === "urged") nextStatus = anyPositive ? "urged" : "pending";
    if (
      nextStatus === followup.status
      && (followup.lastDeliveryStatus ?? null) === status
      && (followup.lastError ?? null) === lastError
    ) {
      return followup;
    }
    const updatedAt = nowIso();
    this.storage.updatePatrolFollowupDeliveryState({
      followupId: followup.followupId,
      ...(nextStatus !== followup.status ? { status: nextStatus } : {}),
      lastDeliveryStatus: status,
      lastError,
      updatedAt,
    });
    return { ...followup, status: nextStatus, lastDeliveryStatus: status, lastError, updatedAt };
  }

  private patrolAssigneeFromFollowup(followup: PatrolFollowupView): PatrolAssignee {
    return {
      role: followup.assigneeRole,
      membershipId: followup.assigneeMembershipId,
      botId: followup.assigneeBotId,
      botName: followup.assigneeBotName,
      sessionUid: followup.assigneeSessionUid,
      hostSessionId: null,
    };
  }

  /** Explicit recipient mention: exact membership when known, otherwise explicit bot token. */
  private patrolAssigneeMentions(assignee: PatrolAssignee): string[] {
    return [assignee.membershipId ? `member:${assignee.membershipId}` : `bot:${assignee.botId}`];
  }

  private buildFollowupUrgeBody(params: {
    readonly followupId: string;
    readonly reminder: Pick<PatrolReminder, "summary" | "streamName" | "reminderKey">;
    readonly assignee: PatrolAssignee;
    readonly urgeNo: number;
  }): string {
    const { followupId, reminder, assignee, urgeNo } = params;
    const roleLabel = assignee.role === "leader" ? "工作线负责人" : "项目经理（PM）";
    const scope = reminder.streamName ? `工作线「${reminder.streamName}」：` : "";
    const prefix = urgeNo <= 1 ? "【巡检催办】" : `【巡检再次催办 · 第 ${urgeNo} 次】`;
    return [
      `${prefix}请${roleLabel} ${assignee.botName || assignee.botId} 处理：${scope}${reminder.summary}`,
      `催办项：${followupId}｜提醒键：${reminder.reminderKey}`,
      `先核对真实委托、现有成果和提案，能引用既有记录就不重复新建。没有明确需求时说明原因，不凭催办虚构目标。`,
      `请在本线形成/更新关键成果 KR 提案后调用 superfish_respond_patrol_followup（followupId="${followupId}", outcome="goal_formed", goalRef=...），或说明当前无目标（outcome="no_goal", explanation=非空说明）。`,
      `仅你可关闭催办项；催办送达不代表已读。`,
    ].join("\n");
  }

  listPatrolFollowups(
    projectKey: string,
    options?: { readonly status?: "active" | "all" },
  ): DomainResult<PatrolFollowupsView> {
    try {
      const detail = this.storage.getProjectDetail(projectKey);
      if (!detail) return errResult("PROJECT_NOT_FOUND", `未找到项目：${projectKey}`);
      const projectId = detail.project.projectId;
      const statusFilter = options?.status === "all" ? "all" : "active";
      // One read of all rows: active rows feed `activeByKey`, closed rows suppress their reminder key.
      const rowsAll = this.storage.listPatrolFollowups(projectId, { status: "all" });
      const activeRows = rowsAll.filter((f) => f.status !== "closed");
      const activeByKey = new Map<string, PatrolFollowupView>();
      for (const row of activeRows) activeByKey.set(row.reminderKey, row);
      const closedReminderKeys = new Set<string>();
      for (const row of rowsAll) {
        if (row.status === "closed") closedReminderKeys.add(row.reminderKey);
      }
      const rows = statusFilter === "all" ? rowsAll : activeRows;
      const followups = rows.map((f) => this.enrichPatrolFollowup(this.syncPatrolFollowupDelivery(f)));
      // `reminders` is the actionable projection: a reminder whose key already has a closed
      // follow-up never resurfaces as an actionable reminder (closed rows stay in `followups`
      // only when status=all for audit/history consumers). `activeCount` stays the active-row count.
      const reminders = buildPatrolReminders(detail)
        .filter((r) => !closedReminderKeys.has(r.reminderKey))
        .map((r) => {
          const active = activeByKey.get(r.reminderKey);
          return {
            ...r,
            activeFollowupId: active?.followupId ?? null,
            activeFollowupStatus: active?.status ?? null,
          };
        });
      return okResult({
        projectId,
        projectKey: detail.project.key,
        projectName: detail.project.name,
        statusFilter,
        reminders,
        followups,
        activeCount: activeRows.length,
        generatedAt: nowIso(),
      });
    } catch (err) {
      return errResult("PATROL_FOLLOWUP_LIST_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  getPatrolFollowup(followupId: string): DomainResult<PatrolFollowupView> {
    const clean = typeof followupId === "string" ? followupId.trim() : "";
    if (!clean) return errResult("INVALID_FOLLOWUP_ID", "followupId 必填");
    try {
      const row = this.storage.getPatrolFollowup(clean);
      if (!row) return errResult("FOLLOWUP_NOT_FOUND", `未找到巡检催办项：${clean}`);
      return okResult(this.enrichPatrolFollowup(this.syncPatrolFollowupDelivery(row)), [
        { kind: "refresh_panel", scope: "projects" },
      ]);
    } catch (err) {
      return errResult("PATROL_FOLLOWUP_GET_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  createPatrolFollowup(params: {
    readonly projectKey: string;
    readonly reminderKey: string;
    readonly actorId?: string;
    readonly actorKind?: ActorKind;
    readonly humanApprovalVerified?: boolean;
    readonly attribution?: Partial<AttributionEnvelope>;
    readonly now?: string;
  }): DomainResult<PatrolFollowupCreateResult> {
    const reminderKey = typeof params.reminderKey === "string" ? params.reminderKey.trim() : "";
    if (!reminderKey) return errResult("REMINDER_KEY_REQUIRED", "reminderKey 必填");
    const gate = this.patrolOwnerGate(params, {
      action: "patrol.followup.create",
      targetKind: "patrol_reminder",
      targetId: reminderKey,
      denyMessage: "创建巡检催办项仅限你显式操作",
    });
    if (!gate.ok) return gate.result;
    const attr = gate.attr;
    try {
      const detail = this.storage.getProjectDetail(params.projectKey);
      if (!detail) return errResult("PROJECT_NOT_FOUND", `未找到项目：${params.projectKey}`);
      const projectId = detail.project.projectId;
      const reminder = buildPatrolReminders(detail).find((r) => r.reminderKey === reminderKey) ?? null;
      if (!reminder) {
        this.recordKrAudit(
          attr,
          "patrol.followup.create",
          "patrol_reminder",
          reminderKey,
          "deny",
          "REMINDER_STALE: 提醒已过期或不存在，请刷新后重试",
          nextId("trace"),
        );
        return errResult("REMINDER_STALE", "提醒已过期或不存在（可能告警条件已消失），请刷新巡检后再试");
      }
      const priorClosed = this.storage
        .listPatrolFollowups(projectId, { status: "all" })
        .find((f) => f.status === "closed" && f.reminderKey === reminderKey);
      if (priorClosed) {
        this.recordKrAudit(
          attr,
          "patrol.followup.create",
          "patrol_followup",
          priorClosed.followupId,
          "deny",
          "FOLLOWUP_CLOSED: 该巡检待办已关闭，不再重复创建",
          nextId("trace"),
        );
        return errResult("FOLLOWUP_CLOSED", "该巡检待办已关闭，不再重复显示；如出现新的提醒条件会重新派生");
      }
      const existing = this.storage.getActivePatrolFollowup(projectId, reminderKey);
      if (existing) {
        this.recordKrAudit(
          attr,
          "patrol.followup.create",
          "patrol_followup",
          existing.followupId,
          "allow",
          "deduped=true: active follow-up already exists",
          nextId("trace"),
        );
        return okResult({
          followup: this.enrichPatrolFollowup(this.syncPatrolFollowupDelivery(existing)),
          reminder,
          deduped: true,
          message: null,
        });
      }
      const assignee = reminder.assignee;
      if (!assignee || !assignee.botId) {
        this.recordKrAudit(
          attr,
          "patrol.followup.create",
          "patrol_reminder",
          reminderKey,
          "deny",
          "NO_ASSIGNEE: 无活跃负责人且无可用 PM 绑定",
          nextId("trace"),
        );
        return errResult("NO_ASSIGNEE", "该提醒当前没有可指派的负责人（无活跃 leader 且无 PM 绑定），无法创建催办");
      }
      const now = params.now ?? nowIso();
      const room = detail.steeringRoom ?? this.storage.ensureSteeringRoom(projectId, "system");
      const roomId = room.roomId;
      const followupId = nextId("patrolFollowup");
      const threadId = nextId("roomThread");
      const mentions = this.patrolAssigneeMentions(assignee);
      const body = this.buildFollowupUrgeBody({ followupId, reminder, assignee, urgeNo: 1 });
      let dedupedRace = false;
      const created = this.storage.runControlTx(() => {
        const again = this.storage.getActivePatrolFollowup(projectId, reminderKey);
        if (again) {
          dedupedRace = true;
          return { followup: again, message: null as RoomMessageView | null };
        }
        const closedAgain = this.storage
          .listPatrolFollowups(projectId, { status: "all" })
          .some((f) => f.status === "closed" && f.reminderKey === reminderKey);
        if (closedAgain) {
          throw codedError("FOLLOWUP_CLOSED", "该巡检待办已关闭，不再重复显示；如出现新的提醒条件会重新派生");
        }
        const msg = this.storage.postRoomMessage({
          roomId,
          sessionUid: null,
          botId: null,
          actor: attr.actorId,
          kind: "decision",
          body,
          refs: [
            followupId,
            `patrol:${reminderKey}`,
            ...(reminder.streamId ? [`stream:${reminder.streamId}`] : []),
          ],
          threadId,
          hopCount: 0,
          mentions,
          deliveryStatus: "pending",
          deliveryDetail: {
            senderOrigin: "human_owner",
            source: "patrol_followup",
            followupId,
            followupIds: [followupId],
            reminderKey,
            threadId,
            targets: [],
          },
          dispatch: true,
        });
        if (!msg) throw codedError("ROOM_NOT_FOUND", `未找到项目推进组房间：${roomId}`);
        const inserted = this.storage.insertPatrolFollowup({
          followupId,
          projectId,
          streamId: reminder.streamId,
          streamName: reminder.streamName ?? "",
          reminderKey,
          reminderKind: reminder.kind,
          conditionKey: reminderKey,
          summary: reminder.summary,
          snapshot: reminder.snapshot,
          assigneeRole: assignee.role,
          assigneeMembershipId: assignee.membershipId,
          assigneeBotId: assignee.botId,
          assigneeBotName: assignee.botName,
          assigneeSessionUid: assignee.sessionUid,
          roomId,
          status: "pending",
          goalRefKind: null,
          goalRefId: null,
          explanation: "",
          messageId: msg.messageId,
          threadId,
          urgeCount: 1,
          lastUrgedAt: now,
          lastDeliveryStatus: "pending",
          lastError: null,
          createdBy: attr.actorId,
          createdAt: now,
          updatedAt: now,
        });
        if (!inserted) throw codedError("FOLLOWUP_INSERT_FAILED", "巡检催办项写入失败");
        this.storage.insertPatrolFollowupUrge({
          followupId,
          urgeNo: 1,
          messageId: msg.messageId,
          actorId: attr.actorId,
          createdAt: now,
        });
        const traceId = nextId("trace");
        const refs: Array<{ kind: string; id: string }> = [
          { kind: "project", id: projectId },
          ...(reminder.streamId ? [{ kind: "stream", id: reminder.streamId }] : []),
          { kind: "room_message", id: msg.messageId },
          { kind: "patrol_followup", id: followupId },
        ];
        const evt = this.storage.appendEvent({
          type: "patrol.followup.created",
          actor: { kind: attr.actorKind, id: attr.actorId },
          subject: { kind: "patrol_followup", id: followupId },
          payload: {
            followupId,
            projectId,
            streamId: reminder.streamId,
            reminderKey,
            kind: reminder.kind,
            alertKind: reminder.alertKind,
            assigneeRole: assignee.role,
            assigneeBotId: assignee.botId,
            assigneeMembershipId: assignee.membershipId,
            messageId: msg.messageId,
            threadId,
          },
          refs,
          traceId,
        });
        this.recordKrAudit(
          attr,
          "patrol.followup.create",
          "patrol_followup",
          followupId,
          "allow",
          `kind=${reminder.kind} assignee=${assignee.role}:${assignee.botId} message=${msg.messageId}`,
          traceId,
          evt.eventId,
        );
        return { followup: inserted, message: msg };
      });
      if (dedupedRace || !created.message) {
        return okResult({
          followup: this.enrichPatrolFollowup(this.syncPatrolFollowupDelivery(created.followup)),
          reminder,
          deduped: true,
          message: null,
        });
      }
      const effects: Effect[] = [
        { kind: "refresh_panel", scope: "projects" },
        { kind: "dispatch_steering_message", roomId, messageId: created.message.messageId, projectId },
      ];
      return okResult(
        {
          followup: this.enrichPatrolFollowup(created.followup),
          reminder,
          deduped: false,
          message: created.message,
        },
        effects,
      );
    } catch (err) {
      return krResultFromError(err, "PATROL_FOLLOWUP_CREATE_FAILED");
    }
  }

  urgePatrolFollowup(params: {
    readonly followupId: string;
    readonly projectKey?: string;
    readonly actorId?: string;
    readonly actorKind?: ActorKind;
    readonly humanApprovalVerified?: boolean;
    readonly attribution?: Partial<AttributionEnvelope>;
    readonly now?: string;
  }): DomainResult<PatrolFollowupCreateResult> {
    const followupId = typeof params.followupId === "string" ? params.followupId.trim() : "";
    if (!followupId) return errResult("INVALID_FOLLOWUP_ID", "followupId 必填");
    const gate = this.patrolOwnerGate(params, {
      action: "patrol.followup.urge",
      targetKind: "patrol_followup",
      targetId: followupId,
      denyMessage: "再次催办巡检催办项仅限你显式操作",
    });
    if (!gate.ok) return gate.result;
    const attr = gate.attr;
    try {
      const now = params.now ?? nowIso();
      const nowMs = Number.isFinite(Date.parse(now)) ? Date.parse(now) : Date.now();
      type UrgeOut =
        | { readonly ok: true; readonly followup: PatrolFollowupView; readonly message: RoomMessageView; readonly roomId: string; readonly reminder: PatrolReminder }
        | { readonly ok: false; readonly code: string; readonly message: string };
      const out = this.storage.runControlTx<UrgeOut>(() => {
        const found = this.storage.getPatrolFollowup(followupId);
        if (!found) return { ok: false, code: "FOLLOWUP_NOT_FOUND", message: `未找到巡检催办项：${followupId}` };
        let row = found;
        const detailForProject = params.projectKey ? this.storage.getProjectDetail(params.projectKey) : null;
        if (params.projectKey && (!detailForProject || detailForProject.project.projectId !== row.projectId)) {
          return { ok: false, code: "FOLLOWUP_NOT_FOUND", message: `未找到巡检催办项：${followupId}` };
        }
        if (row.status === "closed") {
          this.recordKrAudit(attr, "patrol.followup.urge", "patrol_followup", followupId, "deny", "FOLLOWUP_CLOSED: 已关闭催办项不可再次催办", nextId("trace"));
          return { ok: false, code: "FOLLOWUP_CLOSED", message: "催办项已关闭，不可再次催办" };
        }
        // Reconcile with the linked room message before deciding whether this urge is a retry of a
        // failed delivery or a normal follow-up urge.
        if (row.status === "pending" || row.status === "urged") {
          row = this.syncPatrolFollowupDelivery(row);
        }
        // P2-1: while still pending with an unsuccessful last delivery (skipped / failed / recorded /
        // pending), Owner's retry must be immediate — neither the 30-min cooldown nor the 24h quota
        // consumed by failed attempts may block it. Once a delivery succeeds (status→urged) the
        // normal cooldown / 24h≤3 limits apply again.
        const lastDeliverySucceeded =
          row.lastDeliveryStatus === "queued"
          || row.lastDeliveryStatus === "delivered"
          || row.lastDeliveryStatus === "partial";
        const retryAfterFailedDelivery = row.status === "pending" && !lastDeliverySucceeded;
        if (!retryAfterFailedDelivery) {
          const remaining = cooldownRemainingMs(row.lastUrgedAt, nowMs, PATROL_URGE_COOLDOWN_MS);
          if (remaining > 0) {
            const minutes = Math.max(1, Math.ceil(remaining / 60000));
            this.recordKrAudit(attr, "patrol.followup.urge", "patrol_followup", followupId, "deny", `URGE_COOLDOWN: remaining=${minutes}min`, nextId("trace"));
            return { ok: false, code: "URGE_COOLDOWN", message: `催办冷却中：30 分钟内不可重复催办，请约 ${minutes} 分钟后再试` };
          }
          // P2-1: only urges whose message actually got a positive receipt count toward the 24h
          // cap. Failed delivery attempts never consume quota (failed retries are not counted).
          const billableUrgeTimes = row.urges
            .filter((u) => {
              if (!u.messageId) return true;
              const m = this.storage.getRoomMessage(u.messageId);
              return m !== null && this.patrolMessageHasPositiveReceipt(m);
            })
            .map((u) => u.createdAt);
          const recent = countUrgesInWindow(billableUrgeTimes, nowMs, PATROL_URGE_WINDOW_MS);
          if (recent >= PATROL_URGE_MAX_PER_WINDOW) {
            this.recordKrAudit(attr, "patrol.followup.urge", "patrol_followup", followupId, "deny", `URGE_LIMIT: count24h=${recent}`, nextId("trace"));
            return { ok: false, code: "URGE_LIMIT", message: `24 小时内最多催办 ${PATROL_URGE_MAX_PER_WINDOW} 次（含首次），请稍后再试` };
          }
        }
        const assignee = this.patrolAssigneeFromFollowup(row);
        const detail = detailForProject ?? this.storage.getProjectDetail(row.projectId);
        const roomId = row.roomId ?? detail?.steeringRoom?.roomId ?? this.storage.ensureSteeringRoom(row.projectId, "system").roomId;
        const threadId = row.threadId && row.threadId.trim() ? row.threadId.trim() : nextId("roomThread");
        const newCount = row.urgeCount + 1;
        const reminder: PatrolReminder = {
          reminderKey: row.reminderKey,
          projectId: row.projectId,
          kind: row.reminderKind,
          alertKind: typeof row.snapshot.alertKind === "string" ? row.snapshot.alertKind : null,
          streamId: row.streamId,
          streamName: row.streamName,
          summary: row.summary,
          snapshot: row.snapshot,
          assignee,
          activeFollowupId: row.followupId,
          activeFollowupStatus: row.status,
        };
        const msg = this.storage.postRoomMessage({
          roomId,
          sessionUid: null,
          botId: null,
          actor: attr.actorId,
          kind: "decision",
          body: this.buildFollowupUrgeBody({ followupId, reminder, assignee, urgeNo: newCount }),
          refs: [followupId, `patrol:${row.reminderKey}`, ...(row.streamId ? [`stream:${row.streamId}`] : [])],
          threadId,
          hopCount: 0,
          mentions: this.patrolAssigneeMentions(assignee),
          deliveryStatus: "pending",
          deliveryDetail: {
            senderOrigin: "human_owner",
            source: "patrol_followup_urge",
            followupId,
            followupIds: [followupId],
            reminderKey: row.reminderKey,
            urgeNo: newCount,
            threadId,
            targets: [],
          },
          dispatch: true,
        });
        if (!msg) throw codedError("ROOM_NOT_FOUND", `未找到项目推进组房间：${roomId}`);
        const nextStatus = row.status === "pending" || row.status === "urged" ? "pending" : row.status;
        this.storage.updatePatrolFollowupAfterMessage({
          followupId,
          messageId: msg.messageId,
          threadId,
          urgeCount: newCount,
          lastUrgedAt: now,
          status: nextStatus,
          updatedAt: now,
        });
        this.storage.insertPatrolFollowupUrge({
          followupId,
          urgeNo: newCount,
          messageId: msg.messageId,
          actorId: attr.actorId,
          createdAt: now,
        });
        const traceId = nextId("trace");
        const evt = this.storage.appendEvent({
          type: "patrol.followup.urged",
          actor: { kind: attr.actorKind, id: attr.actorId },
          subject: { kind: "patrol_followup", id: followupId },
          payload: {
            followupId,
            projectId: row.projectId,
            streamId: row.streamId,
            reminderKey: row.reminderKey,
            urgeCount: newCount,
            messageId: msg.messageId,
            threadId,
            assigneeRole: assignee.role,
            assigneeBotId: assignee.botId,
            retryAfterFailedDelivery,
          },
          refs: [
            { kind: "project", id: row.projectId },
            ...(row.streamId ? [{ kind: "stream", id: row.streamId }] : []),
            { kind: "room_message", id: msg.messageId },
            { kind: "patrol_followup", id: followupId },
          ],
          traceId,
        });
        this.recordKrAudit(
          attr,
          "patrol.followup.urge",
          "patrol_followup",
          followupId,
          "allow",
          `${retryAfterFailedDelivery ? "retry_after_failed_delivery " : ""}urgeNo=${newCount} assignee=${assignee.role}:${assignee.botId} message=${msg.messageId}`,
          traceId,
          evt.eventId,
        );
        const updated = this.storage.getPatrolFollowup(followupId)!;
        return { ok: true, followup: updated, message: msg, roomId, reminder };
      });
      if (!out.ok) return errResult(out.code, out.message);
      const effects: Effect[] = [
        { kind: "refresh_panel", scope: "projects" },
        { kind: "dispatch_steering_message", roomId: out.roomId, messageId: out.message.messageId, projectId: out.followup.projectId },
      ];
      return okResult(
        {
          followup: this.enrichPatrolFollowup(out.followup),
          reminder: out.reminder,
          deduped: false,
          message: out.message,
        },
        effects,
      );
    } catch (err) {
      return krResultFromError(err, "PATROL_FOLLOWUP_URGE_FAILED");
    }
  }

  closePatrolFollowup(params: {
    readonly followupId: string;
    readonly projectKey?: string;
    readonly reason: unknown;
    readonly note?: unknown;
    readonly actorId?: string;
    readonly actorKind?: ActorKind;
    readonly humanApprovalVerified?: boolean;
    readonly attribution?: Partial<AttributionEnvelope>;
    readonly now?: string;
  }): DomainResult<PatrolFollowupView> {
    const followupId = typeof params.followupId === "string" ? params.followupId.trim() : "";
    if (!followupId) return errResult("INVALID_FOLLOWUP_ID", "followupId 必填");
    const gate = this.patrolOwnerGate(params, {
      action: "patrol.followup.close",
      targetKind: "patrol_followup",
      targetId: followupId,
      denyMessage: "关闭巡检催办项仅限你显式操作",
    });
    if (!gate.ok) return gate.result;
    const attr = gate.attr;
    try {
      const now = params.now ?? nowIso();
      type CloseOut =
        | { readonly ok: true; readonly followup: PatrolFollowupView }
        | { readonly ok: false; readonly code: string; readonly message: string };
      const out = this.storage.runControlTx<CloseOut>(() => {
        const row = this.storage.getPatrolFollowup(followupId);
        if (!row) return { ok: false, code: "FOLLOWUP_NOT_FOUND", message: `未找到巡检催办项：${followupId}` };
        if (params.projectKey) {
          const detail = this.storage.getProjectDetail(params.projectKey);
          if (!detail || detail.project.projectId !== row.projectId) {
            return { ok: false, code: "FOLLOWUP_NOT_FOUND", message: `未找到巡检催办项：${followupId}` };
          }
        }
        if (row.status === "closed") {
          return { ok: false, code: "FOLLOWUP_CLOSED", message: "催办项已关闭，不能重复关闭" };
        }
        const normalized = normalizeCloseReason(params.reason, params.note);
        if (!normalized.ok) {
          this.recordKrAudit(attr, "patrol.followup.close", "patrol_followup", followupId, "deny", `${normalized.code}: ${normalized.message}`, nextId("trace"));
          return { ok: false, code: normalized.code, message: normalized.message };
        }
        const changed = this.storage.closePatrolFollowupRow({
          followupId,
          actorId: attr.actorId,
          closeReason: normalized.reason,
          closeNote: normalized.note,
          closedAt: now,
        });
        if (!changed) return { ok: false, code: "FOLLOWUP_CLOSED", message: "催办项已关闭，不能重复关闭" };
        const traceId = nextId("trace");
        const evt = this.storage.appendEvent({
          type: "patrol.followup.closed",
          actor: { kind: attr.actorKind, id: attr.actorId },
          subject: { kind: "patrol_followup", id: followupId },
          payload: {
            followupId,
            projectId: row.projectId,
            streamId: row.streamId,
            reminderKey: row.reminderKey,
            priorStatus: row.status,
            closeReason: normalized.reason,
            closeNote: normalized.note,
            closedBy: attr.actorId,
          },
          refs: [
            { kind: "project", id: row.projectId },
            ...(row.streamId ? [{ kind: "stream", id: row.streamId }] : []),
            ...(row.messageId ? [{ kind: "room_message", id: row.messageId }] : []),
            { kind: "patrol_followup", id: followupId },
          ],
          traceId,
        });
        this.recordKrAudit(
          attr,
          "patrol.followup.close",
          "patrol_followup",
          followupId,
          "allow",
          `reason=${normalized.reason} priorStatus=${row.status}${normalized.note ? ` note=${normalized.note}` : ""}`,
          traceId,
          evt.eventId,
        );
        const updated = this.storage.getPatrolFollowup(followupId);
        if (!updated) throw codedError("FOLLOWUP_GET_FAILED", "关闭后回读催办项失败");
        return { ok: true, followup: updated };
      });
      if (!out.ok) return errResult(out.code, out.message);
      return okResult(this.enrichPatrolFollowup(this.syncPatrolFollowupDelivery(out.followup)), [
        { kind: "refresh_panel", scope: "projects" },
      ]);
    } catch (err) {
      return krResultFromError(err, "PATROL_FOLLOWUP_CLOSE_FAILED");
    }
  }

  createPatrolFollowupsBatch(params: {
    readonly projectKey: string;
    readonly reminderKeys?: unknown;
    readonly all?: boolean;
    readonly actorId?: string;
    readonly actorKind?: ActorKind;
    readonly humanApprovalVerified?: boolean;
    readonly attribution?: Partial<AttributionEnvelope>;
    readonly now?: string;
  }): DomainResult<PatrolFollowupBatchResult> {
    const gate = this.patrolOwnerGate(params, {
      action: "patrol.followup.batch_create",
      targetKind: "project",
      targetId: String(params.projectKey ?? ""),
      denyMessage: "批量催办巡检提醒仅限你显式操作",
    });
    if (!gate.ok) return gate.result;
    const attr = gate.attr;
    const all = params.all === true;
    const keys = Array.isArray(params.reminderKeys)
      ? [...new Set(params.reminderKeys.map((k) => String(k ?? "").trim()).filter((k) => k.length > 0))]
      : [];
    if (!all && keys.length === 0) {
      return errResult("INVALID_BATCH_REQUEST", "批量催办请求需要 all:true 或非空 reminderKeys 列表");
    }
    try {
      const detail = this.storage.getProjectDetail(params.projectKey);
      if (!detail) return errResult("PROJECT_NOT_FOUND", `未找到项目：${params.projectKey}`);
      const projectId = detail.project.projectId;
      const reminders = buildPatrolReminders(detail);
      const byKey = new Map<string, PatrolReminder>();
      for (const r of reminders) byKey.set(r.reminderKey, r);
      const closedReminderKeys = new Set(
        this.storage
          .listPatrolFollowups(projectId, { status: "all" })
          .filter((f) => f.status === "closed")
          .map((f) => f.reminderKey),
      );
      const closedMessage = "该巡检待办已关闭，不再重复显示；如出现新的提醒条件会重新派生";
      const requested = all
        ? reminders.filter((r) => !closedReminderKeys.has(r.reminderKey)).map((r) => r.reminderKey)
        : keys;
      const now = params.now ?? nowIso();
      const itemMap = new Map<string, PatrolFollowupBatchItem>();
      const effects: Effect[] = [];
      const makeItem = (
        reminderKey: string,
        over: Partial<Omit<PatrolFollowupBatchItem, "reminderKey">>,
      ): PatrolFollowupBatchItem => ({
        reminderKey,
        ok: over.ok ?? false,
        deduped: over.deduped ?? false,
        followupId: over.followupId ?? null,
        status: over.status ?? null,
        followup: over.followup ?? null,
        streamId: over.streamId ?? null,
        summary: over.summary ?? null,
        code: over.code ?? null,
        message: over.message ?? null,
      });
      type Candidate = { readonly reminder: PatrolReminder; readonly assignee: PatrolAssignee };
      const groups = new Map<string, { readonly assignee: PatrolAssignee; readonly candidates: Candidate[] }>();
      for (const key of requested) {
        const rem = byKey.get(key);
        if (!rem) {
          this.recordKrAudit(attr, "patrol.followup.create", "patrol_reminder", key, "deny", "REMINDER_STALE: 提醒已过期或不存在", nextId("trace"));
          itemMap.set(key, makeItem(key, { ok: false, code: "REMINDER_STALE", message: "提醒已过期或不存在（可能告警条件已消失），请刷新巡检后再试" }));
          continue;
        }
        if (closedReminderKeys.has(key)) {
          this.recordKrAudit(attr, "patrol.followup.create", "patrol_reminder", key, "deny", "FOLLOWUP_CLOSED: 已关闭的巡检待办不可重新创建", nextId("trace"));
          itemMap.set(key, makeItem(key, { ok: false, streamId: rem.streamId, summary: rem.summary, code: "FOLLOWUP_CLOSED", message: closedMessage }));
          continue;
        }
        const existing = this.storage.getActivePatrolFollowup(projectId, key);
        if (existing) {
          this.recordKrAudit(attr, "patrol.followup.create", "patrol_followup", existing.followupId, "allow", "deduped=true: active follow-up already exists", nextId("trace"));
          itemMap.set(key, makeItem(key, {
            ok: true,
            deduped: true,
            followupId: existing.followupId,
            status: existing.status,
            followup: this.enrichPatrolFollowup(this.syncPatrolFollowupDelivery(existing)),
            streamId: existing.streamId,
            summary: existing.summary,
          }));
          continue;
        }
        if (!rem.assignee || !rem.assignee.botId) {
          this.recordKrAudit(attr, "patrol.followup.create", "patrol_reminder", key, "deny", "NO_ASSIGNEE: 无活跃负责人且无可用 PM 绑定", nextId("trace"));
          itemMap.set(key, makeItem(key, { ok: false, streamId: rem.streamId, summary: rem.summary, code: "NO_ASSIGNEE", message: "该提醒当前没有可指派的负责人（无活跃 leader 且无 PM 绑定）" }));
          continue;
        }
        const groupKey = `${rem.assignee.role}:${rem.assignee.botId}:${rem.assignee.membershipId ?? ""}`;
        let group = groups.get(groupKey);
        if (!group) {
          group = { assignee: rem.assignee, candidates: [] };
          groups.set(groupKey, group);
        }
        group.candidates.push({ reminder: rem, assignee: rem.assignee });
      }

      for (const group of groups.values()) {
        try {
          const room = detail.steeringRoom ?? this.storage.ensureSteeringRoom(projectId, "system");
          type GroupCreated = { readonly followupId: string; readonly reminder: PatrolReminder; readonly view: PatrolFollowupView };
          type GroupOut =
            | { readonly ok: true; readonly items: PatrolFollowupBatchItem[]; readonly created: GroupCreated[]; readonly message: RoomMessageView | null; readonly roomId: string }
            | { readonly ok: false; readonly code: string; readonly messageText: string };
          const out = this.storage.runControlTx<GroupOut>(() => {
            const items: PatrolFollowupBatchItem[] = [];
            const fresh: Array<{ readonly reminder: PatrolReminder; readonly assignee: PatrolAssignee; readonly followupId: string }> = [];
            for (const cand of group.candidates) {
              const again = this.storage.getActivePatrolFollowup(projectId, cand.reminder.reminderKey);
              if (again) {
                items.push(makeItem(cand.reminder.reminderKey, {
                  ok: true,
                  deduped: true,
                  followupId: again.followupId,
                  status: again.status,
                  followup: this.enrichPatrolFollowup(again),
                  streamId: again.streamId,
                  summary: again.summary,
                }));
                continue;
              }
              const closedAgain = this.storage
                .listPatrolFollowups(projectId, { status: "all" })
                .some((f) => f.status === "closed" && f.reminderKey === cand.reminder.reminderKey);
              if (closedAgain) {
                this.recordKrAudit(attr, "patrol.followup.create", "patrol_reminder", cand.reminder.reminderKey, "deny", "FOLLOWUP_CLOSED: 已关闭的巡检待办不可重新创建", nextId("trace"));
                items.push(makeItem(cand.reminder.reminderKey, {
                  ok: false,
                  streamId: cand.reminder.streamId,
                  summary: cand.reminder.summary,
                  code: "FOLLOWUP_CLOSED",
                  message: closedMessage,
                }));
                continue;
              }
              fresh.push({ reminder: cand.reminder, assignee: cand.assignee, followupId: nextId("patrolFollowup") });
            }
            if (fresh.length === 0) return { ok: true, items, created: [], message: null, roomId: room.roomId };
            const assignee = group.assignee;
            const threadId = nextId("roomThread");
            const roleLabel = assignee.role === "leader" ? "工作线负责人" : "项目经理（PM）";
            const lines = [
              `【巡检批量催办 · 共 ${fresh.length} 项】请${roleLabel} ${assignee.botName || assignee.botId} 处理以下巡检提醒：`,
              ...fresh.map((x, i) =>
                `${i + 1}) [${x.followupId}] ${x.reminder.streamName ? `工作线「${x.reminder.streamName}」：` : ""}${x.reminder.summary}（提醒键 ${x.reminder.reminderKey}）`
              ),
              `逐项核对委托与现有成果。相同目标复用本线有效 KR 或提案 ID，没有依据时说明原因。`,
              `请按 followupId 分别调用 superfish_respond_patrol_followup 回应：形成/更新本线 KR 提案后 outcome="goal_formed" 并带对应 goalRef，或 outcome="no_goal" 并给出非空说明（将 @PM）。`,
              `仅你可关闭催办项；催办送达不代表已读。`,
            ];
            const refs = fresh.flatMap((x) => [
              x.followupId,
              `patrol:${x.reminder.reminderKey}`,
              ...(x.reminder.streamId ? [`stream:${x.reminder.streamId}`] : []),
            ]);
            const msg = this.storage.postRoomMessage({
              roomId: room.roomId,
              sessionUid: null,
              botId: null,
              actor: attr.actorId,
              kind: "decision",
              body: lines.join("\n"),
              refs,
              threadId,
              hopCount: 0,
              mentions: this.patrolAssigneeMentions(assignee),
              deliveryStatus: "pending",
              deliveryDetail: {
                senderOrigin: "human_owner",
                source: "patrol_followup_batch",
                followupIds: fresh.map((x) => x.followupId),
                reminderKeys: fresh.map((x) => x.reminder.reminderKey),
                threadId,
                targets: [],
              },
              dispatch: true,
            });
            if (!msg) throw codedError("ROOM_NOT_FOUND", `未找到项目推进组房间：${room.roomId}`);
            const created: GroupCreated[] = [];
            for (const x of fresh) {
              const inserted = this.storage.insertPatrolFollowup({
                followupId: x.followupId,
                projectId,
                streamId: x.reminder.streamId,
                streamName: x.reminder.streamName ?? "",
                reminderKey: x.reminder.reminderKey,
                reminderKind: x.reminder.kind,
                conditionKey: x.reminder.reminderKey,
                summary: x.reminder.summary,
                snapshot: x.reminder.snapshot,
                assigneeRole: x.assignee.role,
                assigneeMembershipId: x.assignee.membershipId,
                assigneeBotId: x.assignee.botId,
                assigneeBotName: x.assignee.botName,
                assigneeSessionUid: x.assignee.sessionUid,
                roomId: room.roomId,
                status: "pending",
                goalRefKind: null,
                goalRefId: null,
                explanation: "",
                messageId: msg.messageId,
                threadId,
                urgeCount: 1,
                lastUrgedAt: now,
                lastDeliveryStatus: "pending",
                lastError: null,
                createdBy: attr.actorId,
                createdAt: now,
                updatedAt: now,
              });
              if (!inserted) throw codedError("FOLLOWUP_INSERT_FAILED", "巡检催办项写入失败");
              this.storage.insertPatrolFollowupUrge({
                followupId: x.followupId,
                urgeNo: 1,
                messageId: msg.messageId,
                actorId: attr.actorId,
                createdAt: now,
              });
              const traceId = nextId("trace");
              const evt = this.storage.appendEvent({
                type: "patrol.followup.created",
                actor: { kind: attr.actorKind, id: attr.actorId },
                subject: { kind: "patrol_followup", id: x.followupId },
                payload: {
                  followupId: x.followupId,
                  projectId,
                  streamId: x.reminder.streamId,
                  reminderKey: x.reminder.reminderKey,
                  kind: x.reminder.kind,
                  alertKind: x.reminder.alertKind,
                  assigneeRole: x.assignee.role,
                  assigneeBotId: x.assignee.botId,
                  assigneeMembershipId: x.assignee.membershipId,
                  messageId: msg.messageId,
                  threadId,
                  batch: true,
                  batchSize: fresh.length,
                },
                refs: [
                  { kind: "project", id: projectId },
                  ...(x.reminder.streamId ? [{ kind: "stream", id: x.reminder.streamId }] : []),
                  { kind: "room_message", id: msg.messageId },
                  { kind: "patrol_followup", id: x.followupId },
                ],
                traceId,
              });
              this.recordKrAudit(
                attr,
                "patrol.followup.create",
                "patrol_followup",
                x.followupId,
                "allow",
                `batch=true batchSize=${fresh.length} kind=${x.reminder.kind} assignee=${x.assignee.role}:${x.assignee.botId} message=${msg.messageId}`,
                traceId,
                evt.eventId,
              );
              created.push({ followupId: x.followupId, reminder: x.reminder, view: inserted });
            }
            return { ok: true, items, created, message: msg, roomId: room.roomId };
          });
          if (!out.ok) {
            for (const cand of group.candidates) {
              itemMap.set(cand.reminder.reminderKey, makeItem(cand.reminder.reminderKey, {
                ok: false,
                streamId: cand.reminder.streamId,
                summary: cand.reminder.summary,
                code: out.code,
                message: out.messageText,
              }));
            }
            continue;
          }
          for (const it of out.items) itemMap.set(it.reminderKey, it);
          for (const c of out.created) {
            itemMap.set(c.reminder.reminderKey, makeItem(c.reminder.reminderKey, {
              ok: true,
              deduped: false,
              followupId: c.followupId,
              status: c.view.status,
              followup: this.enrichPatrolFollowup(c.view),
              streamId: c.reminder.streamId,
              summary: c.reminder.summary,
            }));
          }
          if (out.message) {
            effects.push({ kind: "refresh_panel", scope: "projects" });
            effects.push({ kind: "dispatch_steering_message", roomId: out.roomId, messageId: out.message.messageId, projectId });
          }
        } catch (err) {
          const messageText = err instanceof Error ? err.message : String(err);
          for (const cand of group.candidates) {
            itemMap.set(cand.reminder.reminderKey, makeItem(cand.reminder.reminderKey, {
              ok: false,
              streamId: cand.reminder.streamId,
              summary: cand.reminder.summary,
              code: "FOLLOWUP_CREATE_FAILED",
              message: messageText,
            }));
          }
        }
      }
      const items = requested.map((k) => itemMap.get(k)).filter((x): x is PatrolFollowupBatchItem => Boolean(x));
      const createdCount = items.filter((x) => x.ok && !x.deduped).length;
      const dedupedCount = items.filter((x) => x.ok && x.deduped).length;
      const failedCount = items.filter((x) => !x.ok).length;
      return okResult({ items, createdCount, dedupedCount, failedCount }, effects);
    } catch (err) {
      return krResultFromError(err, "PATROL_FOLLOWUP_BATCH_FAILED");
    }
  }

  respondPatrolFollowup(params: {
    readonly followupId: string;
    readonly outcome: string;
    readonly explanation?: unknown;
    readonly goalRef?: unknown;
    readonly krId?: unknown;
    readonly actorId: string;
    readonly actorSessionUid?: string | null;
    readonly hostSessionId?: string | null;
    readonly delegationRef?: string | null;
    readonly recordedBy?: string;
    readonly now?: string;
  }): DomainResult<PatrolRespondResult> {
    const followupId = typeof params.followupId === "string" ? params.followupId.trim() : "";
    if (!followupId) return errResult("INVALID_FOLLOWUP_ID", "followupId 必填");
    const actorId = typeof params.actorId === "string" ? params.actorId.trim() : "";
    const attr: AttributionEnvelope = {
      actorKind: "bot",
      actorId: actorId || "unknown-bot",
      onBehalfOf: null,
      recordedBy: (params.recordedBy ?? "tool:superfish_respond_patrol_followup").trim() || "tool:superfish_respond_patrol_followup",
      delegationRef: params.delegationRef ?? null,
    };
    const attrCheck = validateAttributionEnvelope(attr);
    if (!actorId || !attrCheck.ok) {
      return errResult("INVALID_ATTRIBUTION", attrCheck.ok ? "缺少可信调用者身份" : (attrCheck.reason ?? "四格归属留痕失败"));
    }
    const deny = (code: string, message: string, targetId: string = followupId): DomainResult<PatrolRespondResult> => {
      this.recordKrAudit(attr, "patrol.followup.respond", "patrol_followup", targetId, "deny", `${code}: ${message}`, nextId("trace"));
      return errResult(code, message);
    };
    const outcome = typeof params.outcome === "string" ? params.outcome.trim() : "";
    if (outcome !== "goal_formed" && outcome !== "no_goal") {
      return deny("INVALID_OUTCOME", "outcome 必须是 goal_formed 或 no_goal");
    }
    try {
      const row = this.storage.getPatrolFollowup(followupId);
      if (!row) return deny("FOLLOWUP_NOT_FOUND", `未找到巡检催办项：${followupId}`);
      const detail = this.storage.getProjectDetail(row.projectId);
      if (!detail) return deny("PROJECT_NOT_FOUND", `未找到催办项所属项目：${row.projectId}`);
      const memberships = this.storage.listProjectMemberships(row.projectId).filter((m) => m.status === "active");
      if (row.assigneeBotId !== actorId) {
        return deny("FOLLOWUP_ASSIGNEE_MISMATCH", "当前机器人不是该巡检催办项的指派负责人（需为本线 active leader 或指派给 PM 的 active PM），越权/跨线/worker 拒绝");
      }
      let assigneeMembership: ProjectMembershipView | null = null;
      if (row.assigneeRole === "leader") {
        assigneeMembership = memberships.find(
          (m) => m.role === "leader" && m.streamId === row.streamId && m.botId === actorId,
        ) ?? null;
      } else {
        assigneeMembership = memberships.find((m) => m.role === "pm" && m.botId === actorId) ?? null;
      }
      if (!assigneeMembership) {
        return deny("FOLLOWUP_ASSIGNEE_MISMATCH", "当前机器人已不是该巡检催办项的指派负责人（membership 非 active 或岗位/工作线不匹配），拒绝回应");
      }
      if (
        params.actorSessionUid
        && assigneeMembership.sessionUid
        && assigneeMembership.sessionUid !== params.actorSessionUid
      ) {
        return deny("FOLLOWUP_ASSIGNEE_MISMATCH", "当前会话不是该指派负责人绑定的会话，拒绝回应");
      }
      if (row.status === "closed") {
        return deny("FOLLOWUP_CLOSED", "催办项已由你关闭，不可再回应");
      }
      const now = params.now ?? nowIso();
      type RespOut =
        | { readonly ok: true; readonly followup: PatrolFollowupView; readonly message: RoomMessageView | null; readonly roomId: string | null; readonly shouldDispatch: boolean }
        | { readonly ok: false; readonly code: string; readonly message: string };

      if (outcome === "goal_formed") {
        if (!row.streamId) {
          return deny("GOAL_STREAM_REQUIRED", "该催办项没有关联工作线，无法以本线 KR 形成目标；请改用 outcome=no_goal 说明");
        }
        // An explicit goalRef.kind must be key_result; never silently resolve a foreign kind's id.
        if (params.goalRef && typeof params.goalRef === "object" && !Array.isArray(params.goalRef)) {
          const rawKind = (params.goalRef as Record<string, unknown>).kind;
          if (rawKind !== undefined && rawKind !== null && String(rawKind).trim() !== "" && String(rawKind).trim() !== "key_result") {
            return deny("INVALID_GOAL_REF_KIND", "goalRef.kind 仅支持 key_result（本线 KR 或 KR 提案 ID）");
          }
        }
        const refId = extractGoalRefId(params.goalRef, params.krId);
        if (!refId) {
          return deny("GOAL_REF_REQUIRED", "outcome=goal_formed 必须提供 goalRef（本线 KR 或本线 KR 提案 ID）");
        }
        const kr = this.storage.getKeyResult(refId);
        const prop = this.storage.getKrProposal(refId);
        const activeLifecycles: readonly string[] = ["active", "pending_acceptance", "achieved", "rework"];
        const followupCreatedAt = row.createdAt;
        // F4: only a KR proposal submitted AFTER this follow-up (status proposed), or one
        // approved after it (decided_at = approved_at), is evidence of a newly formed goal.
        // `updatedAt` on a pre-existing KR (refreshed by delivery submit / Owner edit) or on an
        // old proposal is NOT evidence and never qualifies.
        const proposalIsFreshAfterFollowup = (p: KrProposalView): boolean =>
          (p.status === "proposed" && p.createdAt >= followupCreatedAt)
          || (p.status === "approved" && p.decidedAt !== null && p.decidedAt >= followupCreatedAt);
        let storedId: string | null = null;
        let refKindForEvent: "key_result" | "kr_proposal" = "key_result";
        if (kr) {
          if (kr.projectId !== row.projectId) return deny("GOAL_REF_WRONG_PROJECT", "引用的关键成果不属于本项目");
          if (kr.streamId !== row.streamId) return deny("GOAL_REF_WRONG_STREAM", "引用的关键成果不属于被催办的这条工作线");
          const freshProposal = this.storage.listKrProposals(row.projectId).find((p) =>
            (p.krId === kr.krId || p.appliedKrId === kr.krId)
            && p.streamId === row.streamId
            && p.proposedById === actorId
            && proposalIsFreshAfterFollowup(p)
          );
          if (freshProposal) {
            storedId = freshProposal.appliedKrId ?? freshProposal.proposalId;
            refKindForEvent = freshProposal.appliedKrId ? "key_result" : "kr_proposal";
          } else if (!activeLifecycles.includes(kr.lifecycle)) {
            return deny("GOAL_REF_NOT_ACTIVE", `引用的关键成果状态为 ${kr.lifecycle}，不属于可计入目标的已认可/待审认可状态`);
          } else if (kr.createdAt < followupCreatedAt) {
            return deny(
              "GOAL_REF_TOO_OLD",
              "引用的关键成果早于本次催办创建，且没有催办后新提交/认可的本线 KR 提案；仅交付提交或编辑刷新 updatedAt 不算新形成目标",
            );
          } else {
            storedId = kr.krId;
            refKindForEvent = "key_result";
          }
        } else if (prop) {
          if (prop.projectId !== row.projectId) return deny("GOAL_REF_WRONG_PROJECT", "引用的 KR 提案不属于本项目");
          if (prop.streamId !== row.streamId) return deny("GOAL_REF_WRONG_STREAM", "引用的 KR 提案不属于被催办的这条工作线");
          if (prop.status !== "proposed" && prop.status !== "approved") {
            return deny("GOAL_REF_NOT_ACTIVE", `引用的 KR 提案状态为 ${prop.status}，不可作为待认可目标`);
          }
          if (prop.proposedById !== actorId) {
            return deny("GOAL_REF_FORBIDDEN", "引用的 KR 提案不是由当前负责人提交，不能作为你的目标回应");
          }
          if (!proposalIsFreshAfterFollowup(prop)) {
            return deny("GOAL_REF_TOO_OLD", "引用的 KR 提案早于本次催办创建且未在催办后获批，请先提交新的本线 KR 提案");
          }
          storedId = prop.appliedKrId ?? prop.proposalId;
          refKindForEvent = prop.appliedKrId ? "key_result" : "kr_proposal";
        } else {
          return deny("GOAL_REF_NOT_FOUND", `未找到引用的关键成果或 KR 提案：${refId}`);
        }
        const out = this.storage.runControlTx<RespOut>(() => {
          const fresh = this.storage.getPatrolFollowup(followupId);
          if (!fresh) return { ok: false, code: "FOLLOWUP_NOT_FOUND", message: "巡检催办项不存在" };
          if (fresh.status === "closed") return { ok: false, code: "FOLLOWUP_CLOSED", message: "催办项已由你关闭，不可再回应" };
          this.storage.updatePatrolFollowupResponse({
            followupId,
            status: "goal_formed",
            goalRefKind: "key_result",
            goalRefId: storedId,
            explanation: typeof params.explanation === "string" ? params.explanation.trim() : "",
            responseByBotId: actorId,
            responseAt: now,
            responseMessageId: null,
            lastDeliveryStatus: fresh.lastDeliveryStatus,
            lastError: fresh.lastError,
            updatedAt: now,
          });
          const traceId = nextId("trace");
          const evt = this.storage.appendEvent({
            type: "patrol.followup.goal_formed",
            actor: { kind: "bot", id: actorId },
            subject: { kind: "patrol_followup", id: followupId },
            payload: {
              followupId,
              projectId: row.projectId,
              streamId: row.streamId,
              reminderKey: row.reminderKey,
              outcome: "goal_formed",
              goalRefKind: "key_result",
              goalRefId: storedId,
              refKind: refKindForEvent,
              responseByBotId: actorId,
              responseAt: now,
            },
            refs: [
              { kind: "project", id: row.projectId },
              ...(row.streamId ? [{ kind: "stream", id: row.streamId }] : []),
              { kind: "patrol_followup", id: followupId },
              { kind: refKindForEvent, id: storedId },
            ],
            traceId,
          });
          this.recordKrAudit(
            attr,
            "patrol.followup.goal_formed",
            "patrol_followup",
            followupId,
            "allow",
            `goalRefKind=key_result goalRefId=${storedId} actorBotId=${actorId}`,
            traceId,
            evt.eventId,
          );
          const updated = this.storage.getPatrolFollowup(followupId);
          if (!updated) throw codedError("FOLLOWUP_GET_FAILED", "回应后回读催办项失败");
          return { ok: true, followup: updated, message: null, roomId: null, shouldDispatch: false };
        });
        if (!out.ok) return deny(out.code, out.message);
        return okResult(
          { followup: this.enrichPatrolFollowup(out.followup), message: null, outcome: "goal_formed" },
          [{ kind: "refresh_panel", scope: "projects" }],
        );
      }

      // outcome === "no_goal"
      const expl = normalizeExplanation(params.explanation);
      if (!expl.ok) return deny(expl.code, expl.message);
      const room = detail.steeringRoom ?? this.storage.ensureSteeringRoom(row.projectId, "system");
      const roomId = room.roomId;
      const out = this.storage.runControlTx<RespOut>(() => {
        const fresh = this.storage.getPatrolFollowup(followupId);
        if (!fresh) return { ok: false, code: "FOLLOWUP_NOT_FOUND", message: "巡检催办项不存在" };
        if (fresh.status === "closed") return { ok: false, code: "FOLLOWUP_CLOSED", message: "催办项已由你关闭，不可再回应" };
        const threadId = fresh.threadId && fresh.threadId.trim() ? fresh.threadId.trim() : nextId("roomThread");
        const stats = this.storage.getRoomSteeringHopStats(roomId, threadId, null);
        const hop = computeHopFromStats(stats, null, MAX_STEERING_HOPS);
        const blocked = hop.blockedByHopLimit;
        const body = [
          `【巡检催办回应 · 当前无目标】催办项 ${followupId}（${fresh.summary}）`,
          expl.text,
          `请 PM 对照用户原话和已有成果，判断是否遗漏委托。确有缺口时提议 KR，已有覆盖或暂无目标时不重复立项。`,
        ].join("\n");
        const deliveryStatus: RoomMessageDeliveryStatus = blocked ? "skipped" : "pending";
        const msg = this.storage.postRoomMessage({
          roomId,
          sessionUid: params.actorSessionUid ?? assigneeMembership.sessionUid ?? null,
          botId: actorId,
          actor: assigneeMembership.botName || actorId,
          kind: "status",
          body,
          refs: [followupId, ...(fresh.streamId ? [`stream:${fresh.streamId}`] : [])],
          threadId,
          hopCount: hop.effectiveHop,
          mentions: ["role:pm"],
          deliveryStatus,
          deliveryDetail: blocked
            ? {
                senderOrigin: "bot",
                source: "patrol_followup_no_goal",
                followupId,
                blockedByHopLimit: true,
                reason: hop.reason,
                hopCount: hop.effectiveHop,
                threadHop: hop.threadHop,
                roomHop: hop.roomHop,
                nextHop: hop.effectiveHop + 1,
                threadId,
                targets: [],
              }
            : {
                senderOrigin: "bot",
                source: "patrol_followup_no_goal",
                followupId,
                hopCount: hop.effectiveHop,
                nextHop: hop.effectiveHop + 1,
                threadId,
                targets: [],
              },
          dispatch: !blocked,
        });
        if (!msg) throw codedError("ROOM_NOT_FOUND", `未找到项目推进组房间：${roomId}`);
        this.storage.updatePatrolFollowupResponse({
          followupId,
          status: "explained",
          goalRefKind: null,
          goalRefId: null,
          explanation: expl.text,
          responseByBotId: actorId,
          responseAt: now,
          responseMessageId: msg.messageId,
          threadId,
          lastDeliveryStatus: deliveryStatus,
          lastError: blocked ? (hop.reason ?? "已达自动流转上限，未能通知 PM") : null,
          updatedAt: now,
        });
        const traceId = nextId("trace");
        const evt = this.storage.appendEvent({
          type: "patrol.followup.explained",
          actor: { kind: "bot", id: actorId },
          subject: { kind: "patrol_followup", id: followupId },
          payload: {
            followupId,
            projectId: row.projectId,
            streamId: row.streamId,
            reminderKey: row.reminderKey,
            outcome: "no_goal",
            explanation: expl.text,
            responseMessageId: msg.messageId,
            threadId,
            mentions: ["role:pm"],
            deliveryStatus,
            responseByBotId: actorId,
            responseAt: now,
          },
          refs: [
            { kind: "project", id: row.projectId },
            ...(row.streamId ? [{ kind: "stream", id: row.streamId }] : []),
            { kind: "patrol_followup", id: followupId },
            { kind: "room_message", id: msg.messageId },
          ],
          traceId,
        });
        this.recordKrAudit(
          attr,
          "patrol.followup.explained",
          "patrol_followup",
          followupId,
          "allow",
          `responseMessageId=${msg.messageId} threadId=${threadId} mentions=role:pm delivery=${deliveryStatus} actorBotId=${actorId}`,
          traceId,
          evt.eventId,
        );
        const updated = this.storage.getPatrolFollowup(followupId);
        if (!updated) throw codedError("FOLLOWUP_GET_FAILED", "回应后回读催办项失败");
        return { ok: true, followup: updated, message: msg, roomId, shouldDispatch: !blocked };
      });
      if (!out.ok) return deny(out.code, out.message);
      const effects: Effect[] = [{ kind: "refresh_panel", scope: "projects" }];
      if (out.shouldDispatch && out.message) {
        effects.push({ kind: "dispatch_steering_message", roomId: out.roomId ?? roomId, messageId: out.message.messageId, projectId: row.projectId });
      }
      return okResult(
        { followup: this.enrichPatrolFollowup(out.followup), message: out.message, outcome: "no_goal" },
        effects,
      );
    } catch (err) {
      return krResultFromError(err, "PATROL_FOLLOWUP_RESPOND_FAILED");
    }
  }

  /** Owner-only manual nudge for a Key Result; follows KR owner -> stream leader -> PM priority. */
  nudgeKeyResult(params: {
    readonly projectKey: string;
    readonly krId: string;
    readonly note?: unknown;
    readonly actorId?: string;
    readonly actorKind?: ActorKind;
    readonly humanApprovalVerified?: boolean;
    readonly attribution?: Partial<AttributionEnvelope>;
    readonly now?: string;
  }): DomainResult<KeyResultNudgeResult> {
    const krId = typeof params.krId === "string" ? params.krId.trim() : "";
    if (!krId) return errResult("INVALID_KR_ID", "krId 必填");
    const gate = this.patrolOwnerGate(params, {
      action: "project.kr.nudge",
      targetKind: "key_result",
      targetId: krId,
      denyMessage: "关键成果手动催办仅限你显式操作",
    });
    if (!gate.ok) return gate.result;
    const attr = gate.attr;
    try {
      const detail = this.storage.getProjectDetail(params.projectKey);
      if (!detail) return errResult("PROJECT_NOT_FOUND", `未找到项目：${params.projectKey}`);
      const kr = detail.keyResults.find((k) => k.krId === krId) ?? null;
      if (!kr) {
        this.recordKrAudit(attr, "project.kr.nudge", "key_result", krId, "deny", "KR_NOT_FOUND: 不属于该项目或不存在", nextId("trace"));
        return errResult("KR_NOT_FOUND", `未找到该项目的关键成果：${krId}`);
      }
      const nudgeable: readonly string[] = ["active", "rework", "pending_acceptance"];
      if (!nudgeable.includes(kr.lifecycle)) {
        this.recordKrAudit(attr, "project.kr.nudge", "key_result", krId, "deny", `KR_NOT_NUDGEABLE: lifecycle=${kr.lifecycle}`, nextId("trace"));
        return errResult(
          "KR_NOT_NUDGEABLE",
          `关键成果当前状态为 ${kr.lifecycle}，不可催办（仅 active / rework / pending_acceptance 可催办；legacy_unreviewed / achieved / retired 拒绝）`,
        );
      }
      const now = params.now ?? nowIso();
      const note = typeof params.note === "string" ? params.note.trim() : "";
      if (kr.lifecycle === "pending_acceptance") {
        const enq = this.storage.enqueueAttention({
          kind: "review",
          targetKind: "human",
          targetId: "owner",
          sourceKind: "key_result",
          sourceId: kr.krId,
          projectId: kr.projectId,
          reason: `关键成果「${kr.title}」交付待你验收`,
          dedupKey: `kr:${kr.krId}:acceptance_waiting`,
          topicKey: `kr:${kr.krId}`,
        });
        const traceId = nextId("trace");
        const evt = this.storage.appendEvent({
          type: "project.kr.nudged",
          actor: { kind: attr.actorKind, id: attr.actorId },
          subject: { kind: "key_result", id: kr.krId },
          payload: {
            krId: kr.krId,
            projectId: kr.projectId,
            streamId: kr.streamId,
            lifecycle: kr.lifecycle,
            mode: "owner_attention",
            attentionId: enq.item.attentionId,
            deduplicated: enq.deduplicated,
          },
          refs: [
            { kind: "project", id: kr.projectId },
            ...(kr.streamId ? [{ kind: "stream", id: kr.streamId }] : []),
            { kind: "key_result", id: kr.krId },
          ],
          traceId,
        });
        this.recordKrAudit(
          attr,
          "project.kr.nudge",
          "key_result",
          kr.krId,
          "allow",
          `mode=owner_attention attentionId=${enq.item.attentionId} deduplicated=${enq.deduplicated}`,
          traceId,
          evt.eventId,
        );
        return okResult(
          {
            krId: kr.krId,
            projectId: kr.projectId,
            mode: "owner_attention",
            recipient: null,
            messageId: null,
            threadId: null,
            roomId: null,
            message: null,
            deliveryStatus: enq.deduplicated ? "attention_already_open" : "attention_queued",
            deliveryDetail: {
              attentionId: enq.item.attentionId,
              dedupKey: `kr:${kr.krId}:acceptance_waiting`,
              deduplicated: enq.deduplicated,
              targetKind: "human",
              targetId: "owner",
            },
            lastError: null,
            attention: enq.item as unknown as Record<string, unknown>,
          },
          [{ kind: "refresh_panel", scope: "overview" }, { kind: "refresh_panel", scope: "projects" }],
        );
      }
      const memberships = this.storage.listProjectMemberships(kr.projectId).filter((m) => m.status === "active");
      const wakeable = (m: ProjectMembershipView): boolean =>
        Boolean(m.sessionUid && m.hostSessionId && m.sessionStatus && m.sessionStatus !== "closed" && m.sessionStatus !== "lost");
      const sorted = (arr: readonly ProjectMembershipView[]): ProjectMembershipView[] =>
        [...arr].sort((a, b) => {
          const s = Number(wakeable(b)) - Number(wakeable(a));
          if (s !== 0) return s;
          return a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0;
        });
      type Source = "owner_bot" | "stream_leader" | "pm";
      const toAssignee = (m: ProjectMembershipView, source: Source): PatrolAssignee & { readonly source: Source } => ({
        role: m.role === "leader" ? "leader" : "pm",
        membershipId: m.membershipId,
        botId: m.botId,
        botName: m.botName,
        sessionUid: m.sessionUid,
        hostSessionId: m.hostSessionId,
        source,
      });
      let recipient: (PatrolAssignee & { readonly source: Source }) | null = null;
      let mention = "";
      if (kr.ownerBotId) {
        const ownerMem = sorted(memberships.filter((m) => m.botId === kr.ownerBotId)).find(wakeable);
        if (ownerMem) {
          recipient = toAssignee(ownerMem, "owner_bot");
          mention = `bot:${ownerMem.botId}`;
        }
      }
      if (!recipient && kr.streamId) {
        const leaderMem = sorted(memberships.filter((m) => m.role === "leader" && m.streamId === kr.streamId))[0];
        if (leaderMem) {
          recipient = toAssignee(leaderMem, "stream_leader");
          mention = `stream:${kr.streamId}`;
        }
      }
      if (!recipient) {
        const pmMem = sorted(memberships.filter((m) => m.role === "pm"))[0];
        if (pmMem) {
          recipient = toAssignee(pmMem, "pm");
          mention = "role:pm";
        }
      }
      if (!recipient) {
        this.recordKrAudit(
          attr,
          "project.kr.nudge",
          "key_result",
          kr.krId,
          "deny",
          "NUDGE_RECIPIENT_UNAVAILABLE: 无活跃 KR 负责人/本线 leader/PM 绑定",
          nextId("trace"),
        );
        return errResult(
          "NUDGE_RECIPIENT_UNAVAILABLE",
          "未找到可用的催办收件人：KR 负责人不是 active 成员或未绑定可唤醒会话，本线无 active leader，项目无 active PM；未发送任何消息",
        );
      }
      const room = detail.steeringRoom ?? this.storage.ensureSteeringRoom(kr.projectId, "system");
      const threadId = nextId("roomThread");
      const roleLabel = recipient.source === "owner_bot" ? "KR 负责人" : recipient.source === "stream_leader" ? "工作线负责人" : "项目经理（PM）";
      const lines = [
        `【关键成果催办】《${kr.title}》${kr.lifecycle === "rework" ? "（交付被退回，待重新提交）" : ""}`,
        `关键成果：${kr.krId}｜项目：${detail.project.name}（${detail.project.key}）${kr.streamName ? `｜工作线：${kr.streamName}` : ""}｜当前状态：${kr.lifecycle}`,
        `请${roleLabel} ${recipient.botName || recipient.botId} 按验收标准推进交付并提交证据：${kr.acceptance}`,
        ...(kr.deliverable ? [`要交付：${kr.deliverable}`] : []),
        ...(kr.visibleOutcome ? [`最终看到：${kr.visibleOutcome}`] : []),
        ...(kr.dueAt ? [`截止：${kr.dueAt}`] : []),
        ...(note ? [`你备注：${note}`] : []),
        `请先核对当前版本和在途交付。有退回意见时针对原问题复验。有提交权限再提交，否则把位置和验证依据交负责人。受阻请指出缺的条件和仍可推进的部分，不代替用户验收。`,
        `（本条为你手动催办；仅发送提醒，不代表已读或已达成。）`,
      ];
      const msg = this.storage.postRoomMessage({
        roomId: room.roomId,
        sessionUid: null,
        botId: null,
        actor: attr.actorId,
        kind: "decision",
        body: lines.join("\n"),
        refs: [kr.krId],
        threadId,
        hopCount: 0,
        mentions: [mention],
        deliveryStatus: "pending",
        deliveryDetail: {
          senderOrigin: "human_owner",
          source: "kr_nudge",
          krId: kr.krId,
          recipientSource: recipient.source,
          recipientRole: recipient.role,
          recipientBotId: recipient.botId,
          recipientMembershipId: recipient.membershipId,
          threadId,
          targets: [],
        },
        dispatch: true,
      });
      if (!msg) throw codedError("ROOM_NOT_FOUND", `未找到项目推进组房间：${room.roomId}`);
      const traceId = nextId("trace");
      const evt = this.storage.appendEvent({
        type: "project.kr.nudged",
        actor: { kind: attr.actorKind, id: attr.actorId },
        subject: { kind: "key_result", id: kr.krId },
        payload: {
          krId: kr.krId,
          projectId: kr.projectId,
          streamId: kr.streamId,
          lifecycle: kr.lifecycle,
          mode: "steering",
          recipientSource: recipient.source,
          recipientRole: recipient.role,
          recipientBotId: recipient.botId,
          messageId: msg.messageId,
          threadId,
          mention,
        },
        refs: [
          { kind: "project", id: kr.projectId },
          ...(kr.streamId ? [{ kind: "stream", id: kr.streamId }] : []),
          { kind: "key_result", id: kr.krId },
          { kind: "room_message", id: msg.messageId },
          { kind: "bot", id: recipient.botId },
        ],
        traceId,
      });
      this.recordKrAudit(
        attr,
        "project.kr.nudge",
        "key_result",
        kr.krId,
        "allow",
        `mode=steering lifecycle=${kr.lifecycle} recipient=${recipient.source}:${recipient.botId} mention=${mention} message=${msg.messageId}`,
        traceId,
        evt.eventId,
      );
      const effects: Effect[] = [
        { kind: "refresh_panel", scope: "projects" },
        { kind: "dispatch_steering_message", roomId: room.roomId, messageId: msg.messageId, projectId: kr.projectId },
      ];
      return okResult(
        {
          krId: kr.krId,
          projectId: kr.projectId,
          mode: "steering",
          recipient,
          messageId: msg.messageId,
          threadId,
          roomId: room.roomId,
          message: msg,
          deliveryStatus: "pending",
          deliveryDetail: msg.deliveryDetail,
          lastError: null,
          attention: null,
        },
        effects,
      );
    } catch (err) {
      return krResultFromError(err, "KR_NUDGE_FAILED");
    }
  }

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
  }): DomainResult<QuestionTicketView> {
    try {
      const created = this.storage.runControlTx(() => {
        const ticket = this.storage.createQuestionTicket(params);
        if (ticket.projectId) {
          const room = this.storage.ensureSteeringRoom(ticket.projectId, "system");
          const firstQ = ticket.questions[0]?.question ?? "新执行提问";
          const summary =
            ticket.status === "awaiting_human"
              ? `【待你必答 · 执行暂停】${ticket.sourceBotName ?? "执行成员"} 提问：${firstQ}`
              : `【现场提问已转交负责人】${ticket.sourceBotName ?? "执行成员"} → ${ticket.leaderBotName ?? "团队负责人"}：${firstQ}`;
          this.storage.postRoomMessage({
            roomId: room.roomId,
            sessionUid: ticket.sourceSessionUid,
            botId: ticket.sourceBotId,
            actor: ticket.sourceBotName ?? "执行成员",
            kind: ticket.status === "awaiting_human" ? "decision" : "status",
            body: summary,
            refs: [ticket.ticketId],
            mentions: ["none"],
            deliveryStatus: "recorded",
            deliveryDetail: { senderOrigin: "system" },
          });
        }
        return ticket;
      });
      return okResult(created, [{ kind: "refresh_panel", scope: "projects" }]);
    } catch (err) {
      return errResult("TICKET_CREATE_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  listQuestionTickets(filter?: {
    readonly projectId?: string | null;
    readonly status?: QuestionTicketStatus;
    readonly limit?: number;
  }): DomainResult<readonly QuestionTicketView[]> {
    try {
      return okResult(this.storage.listQuestionTickets(filter));
    } catch (err) {
      return errResult("TICKET_LIST_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  getQuestionTicket(ticketId: string): DomainResult<QuestionTicketView> {
    try {
      const t = this.storage.getQuestionTicket(ticketId);
      if (!t) return errResult("TICKET_NOT_FOUND", `未找到提问单：${ticketId}`);
      return okResult(t);
    } catch (err) {
      return errResult("TICKET_GET_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  escalateQuestionTicket(params: {
    readonly ticketId: string;
    readonly target: "pm" | "human";
    readonly leaderContext: string;
    readonly recommendation?: string;
    readonly actorKind: string;
    readonly actorId: string;
  }): DomainResult<QuestionTicketView> {
    try {
      const updated = this.storage.runControlTx(() => {
        const ticket = this.storage.escalateQuestionTicket(params);
        if (!ticket) return null;
        if (ticket.projectId) {
          const room = this.storage.ensureSteeringRoom(ticket.projectId, params.actorId);
          const firstQ = ticket.questions[0]?.question ?? "";
          this.storage.postRoomMessage({
            roomId: room.roomId,
            botId: ticket.leaderBotId,
            actor: ticket.leaderBotName ?? params.actorId,
            kind: "decision",
            body:
              params.target === "human"
                ? `【升级至人类必答 · 执行已阻塞】原问题：${firstQ}\n负责人背景说明：${params.leaderContext}${params.recommendation ? `\n建议方案：${params.recommendation}` : ""}`
                : `【升级至项目经理】原问题：${firstQ}\n背景说明：${params.leaderContext}`,
            refs: [ticket.ticketId],
            mentions: ["none"],
            deliveryStatus: "recorded",
            deliveryDetail: { senderOrigin: "system" },
          });
        }
        return ticket;
      });
      if (!updated) return errResult("TICKET_NOT_OPEN", "该提问单已处理完成或不存在");
      const effects: Effect[] = [{ kind: "refresh_panel", scope: "projects" }];
      if (params.target === "pm") {
        effects.push({
          kind: "notify_ticket_escalated",
          ticketId: updated.ticketId,
          projectId: updated.projectId,
          target: "pm",
        });
      }
      return okResult(updated, effects);
    } catch (err) {
      return errResult("TICKET_ESCALATE_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  resolveQuestionTicket(params: {
    readonly ticketId: string;
    readonly status: "answered" | "aborted" | "timed_out";
    readonly answers?: readonly QuestionAnswerItem[] | null;
    readonly handledByKind?: string;
    readonly handledById?: string;
    readonly attribution?: Partial<AttributionEnvelope>;
  }): DomainResult<QuestionTicketView> {
    try {
      const existing = this.storage.getQuestionTicket(params.ticketId);
      if (!existing) return errResult("TICKET_NOT_OPEN", "该提问单已关闭或不存在");

      const recordedBy = params.attribution?.recordedBy ?? "";
      const rawHandlerId = (params.handledById ?? "").trim();

      if (params.handledByKind === "human") {
        const attributionActorKind =
          typeof params.attribution?.actorKind === "string"
            ? params.attribution.actorKind.trim().toLowerCase()
            : "";
        if (
          recordedBy.startsWith("tool:") ||
          recordedBy.startsWith("runtime:") ||
          (params.attribution?.actorKind !== undefined && attributionActorKind !== "human") ||
          !rawHandlerId ||
          NON_HUMAN_ACTOR_ID_RE.test(rawHandlerId)
        ) {
          this.storage.appendAudit({
            actorKind: "bot",
            actorId: rawHandlerId || "unknown",
            action: "question.ticket.resolve",
            targetKind: "question_ticket",
            targetId: params.ticketId,
            decision: "deny",
            reason: "检测到工具或非人类主体伪造 handledByKind=human 结单提问，按不可代人门拒绝",
            traceId: nextId("trace"),
            onBehalfOf: null,
            recordedBy: recordedBy || "domain:question_resolve",
            delegationRef: params.attribution?.delegationRef ?? null,
          });
          return errResult("HUMAN_GATE_VIOLATION", "检测到非人类主体伪造人类身份结单提问，已拒绝");
        }
      }

      // awaiting_human is a human-only boundary: NO non-human caller may terminate it, whether by
      // "answered", "aborted" or "timed_out". Only an explicitly human-verified resolution may close it.
      if (existing.status === "awaiting_human" && params.handledByKind !== "human") {
        this.storage.appendAudit({
          actorKind: params.handledByKind || "bot",
          actorId: rawHandlerId || "unknown",
          action: "question.ticket.resolve",
          targetKind: "question_ticket",
          targetId: params.ticketId,
          decision: "deny",
          reason: "提问单处于 awaiting_human（人类必答）状态，禁止非人类主体以任何状态终止或代答结单",
          traceId: nextId("trace"),
          onBehalfOf: params.attribution?.onBehalfOf ?? null,
          recordedBy: recordedBy || "domain:question_resolve",
          delegationRef: params.attribution?.delegationRef ?? null,
        });
        return errResult("HUMAN_GATE_REQUIRED", "该提问单处于等待人类必答态（awaiting_human），禁止非人类主体终止或结单");
      }

      let normalizedAnswers = params.answers;
      if (params.status === "answered") {
        const validated = validateAndNormalizeAnswers(existing.questions, params.answers ?? []);
        if (!validated.ok) {
          return errResult(validated.code, validated.message);
        }
        normalizedAnswers = validated.answers;
      }

      const attr = resolveAttributionEnvelope({
        actorKind: (params.handledByKind as ActorKind | undefined) ?? "worker",
        actorId: rawHandlerId || "system",
        recordedBy: params.handledByKind === "human" ? "panel:question_resolve" : "runtime:question_resolve",
        override: params.attribution,
      });

      const updated = runAuditedControlTx(
        this.storage,
        {
          attr,
          audit: (ticket) => ({
            action: `question.ticket.${params.status}`,
            targetKind: "question_ticket",
            targetId: ticket.ticketId,
            reason: existing.status === "awaiting_human" ? "human_answered_awaiting_ticket" : `resolved:${params.status}`,
          }),
        },
        () => {
          const ticket = this.storage.resolveQuestionTicket({
            ...params,
            answers: normalizedAnswers,
          });
          if (!ticket) return null;
          if (ticket.projectId && params.status === "answered") {
            const room = this.storage.ensureSteeringRoom(ticket.projectId, rawHandlerId || "owner");
            const ansPreview = (normalizedAnswers ?? [])
              .map((a) => [...a.selected, ...(a.custom ? [a.custom] : [])].join(" / "))
              .filter(Boolean)
              .join("；");
            const byLabel = params.handledByKind === "human" ? "你（人类拍板）" : ((ticket.leaderBotName ?? rawHandlerId) || "负责人");
            this.storage.postRoomMessage({
              roomId: room.roomId,
              actor: byLabel,
              kind: "decision",
              body: `【已答复并恢复执行】答复人：${byLabel} → ${ansPreview}`,
              refs: [ticket.ticketId],
              mentions: ["none"],
              deliveryStatus: "recorded",
              deliveryDetail: { senderOrigin: "system" },
            });
          }
          return ticket;
        },
      );
      if (!updated) return errResult("TICKET_NOT_OPEN", "该提问单已关闭或不存在");
      return okResult(updated, [{ kind: "refresh_panel", scope: "projects" }]);
    } catch (err) {
      return errResult("TICKET_RESOLVE_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  bindProjectRoot(
    projectKey: string,
    rootPath: string | null,
    actorId: string,
    options?: CallAttributionOptions,
  ): DomainResult<ProjectSummaryView> {
    if (rootPath && hasPathTraversal(rootPath)) {
      return errResult("INVALID_ROOT_PATH", "root_path cannot contain traversal segments or null bytes");
    }
    const attr = resolveAttributionEnvelope({
      actorKind: options?.actorKind ?? "human",
      actorId,
      recordedBy: "panel:projects",
      override: options?.attribution,
    });
    const attrCheck = validateAttributionEnvelope(attr);
    if (!attrCheck.ok) {
      return errResult("POLICY_DENIED", attrCheck.reason ?? "四格归属留痕校验失败");
    }
    try {
      const trimmedRoot = typeof rootPath === "string" ? rootPath.trim() : "";
      if (trimmedRoot.length > 0) {
        const detail = this.storage.getProjectDetail(projectKey);
        if (!detail) return errResult("PROJECT_NOT_FOUND", `Project not found: ${projectKey}`);
        const check = this.evaluatePolicy({
          actorKind: attr.actorKind,
          actorId: attr.actorId,
          capability: "project.root.bind",
          scopeKind: "project",
          scopeId: detail.project.projectId,
          targetPath: trimmedRoot,
          reason: "bind_project_root",
          auditAction: "project.root.bind",
          auditTargetKind: "project",
          auditTargetId: detail.project.projectId,
          attribution: attr,
        });
        if (!check.ok || !check.data.allowed) {
          return errResult("POLICY_DENIED", check.ok ? check.data.reason : check.message);
        }
      }
      const updated = runAuditedControlTx(
        this.storage,
        {
          attr,
          audit: (proj) => ({
            action: "project.bind_root",
            targetKind: "project",
            targetId: proj.projectId,
            reason: "owner_action",
          }),
          event: (proj) => ({
            type: "project.root_bound",
            subject: { kind: "project", id: proj.projectId },
            payload: { key: proj.key, rootPath: proj.rootPath },
            refs: [{ kind: "project", id: proj.projectId }],
          }),
        },
        () => this.storage.bindProjectRoot(projectKey, rootPath),
      );
      if (!updated) return errResult("PROJECT_NOT_FOUND", `Project not found: ${projectKey}`);
      return okResult(updated, [{ kind: "refresh_panel", scope: "projects" }]);
    } catch (err) {
      return errResult("PROJECT_BIND_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  saveProjectGoal(
    projectKey: string,
    title: string,
    content: string,
    actorId: string,
    options?: CallAttributionOptions,
  ): DomainResult<DocRecordView> {
    if (!content || content.trim().length === 0) {
      return errResult("EMPTY_GOAL_CONTENT", "Goal document content cannot be empty");
    }
    const attr = resolveAttributionEnvelope({
      actorKind: options?.actorKind ?? "human",
      actorId,
      recordedBy: "panel:projects",
      override: options?.attribution,
    });
    try {
      const doc = this.storage.runControlTx(() => {
        const saved = this.storage.saveProjectGoal(projectKey, title, content, attr.actorId);
        if (!saved) return null;
        const traceId = nextId("trace");
        this.storage.appendEvent({
          type: "project.goal_updated",
          actor: { kind: attr.actorKind, id: attr.actorId },
          subject: { kind: "doc", id: saved.docId },
          payload: { projectKey, version: saved.version, sha256: saved.sha256, path: saved.path },
          refs: [
            { kind: "doc", id: saved.docId },
            ...(saved.projectId ? [{ kind: "project", id: saved.projectId }] : []),
          ],
          traceId,
        });
        return saved;
      });
      if (!doc) return errResult("PROJECT_NOT_FOUND", `Project not found: ${projectKey}`);
      return okResult(doc, [{ kind: "refresh_panel", scope: "projects" }]);
    } catch (err) {
      return errResult("GOAL_SAVE_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  readDocContent(
    docId: string,
    compareToDocId?: string | null,
  ): DomainResult<{
    readonly doc: DocRecordView;
    readonly content: string;
    readonly diff?: readonly DiffLine[];
  }> {
    try {
      const res = this.storage.readDocContent(docId);
      if (!res) return errResult("DOC_NOT_FOUND", `Document not found: ${docId}`);
      if (compareToDocId) {
        const prev = this.storage.readDocContent(compareToDocId);
        if (prev) {
          return okResult({
            ...res,
            diff: computeLineDiff(prev.content, res.content),
          });
        }
      }
      return okResult(res);
    } catch (err) {
      return errResult("DOC_READ_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  updateStreamWeight(
    projectKey: string,
    streamId: string,
    weight: number,
    actorId: string,
    options?: CallAttributionOptions,
  ): DomainResult<{ readonly projectKey: string; readonly streamId: string; readonly weight: number }> {
    if (!Number.isFinite(weight) || weight < 0 || weight > 1000) {
      return errResult("INVALID_WEIGHT", "Display weight must be between 0 and 1000");
    }
    const attr = resolveAttributionEnvelope({
      actorKind: options?.actorKind ?? "human",
      actorId,
      recordedBy: "panel:projects",
      override: options?.attribution,
    });
    try {
      const ok = this.storage.runControlTx(() => {
        const updated = this.storage.updateStreamWeight(projectKey, streamId, weight, attr.actorId);
        if (!updated) return false;
        this.storage.appendEvent({
          type: "stream.weight_updated",
          actor: { kind: attr.actorKind, id: attr.actorId },
          subject: { kind: "stream", id: streamId },
          payload: { projectKey, streamId, progressWeight: weight, displayOnly: true },
          refs: [{ kind: "stream", id: streamId }],
          traceId: nextId("trace"),
        });
        return true;
      });
      if (!ok) return errResult("STREAM_NOT_FOUND", `Stream ${streamId} not found in project ${projectKey}`);
      return okResult({ projectKey, streamId, weight }, [{ kind: "refresh_panel", scope: "projects" }]);
    } catch (err) {
      return errResult("STREAM_WEIGHT_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  upsertSession(input: UpsertSessionInput): DomainResult<SessionView> {
    if (!input.host || !input.sessionId) {
      return errResult("INVALID_SESSION", "host and sessionId are required");
    }
    try {
      // v2.7 C1 — audit ONLY when the human-visible title actually changes.
      //
      // `upsertSession` sits on the SessionRuntime heartbeat path (every session create / update /
      // presence refresh), so an unconditional appendAudit here would bury `sf_audit` under tens of
      // thousands of no-op rows and make the real governance trail unfindable. A title change is the
      // user-visible mutation that `superfish_session_status` performs, and that deserves a
      // four-cell row; heartbeat upserts do not.
      const previousSession = this.storage.getSessionByHostId(input.host, input.sessionId);
      const previousTitle = previousSession === null ? null : previousSession.title;
      const sess = this.storage.upsertSession(input);
      // v3.1 P1-1b: an explicit revival/reactivation (or a legitimate host sync back to
      // active/idle) retires the old tombstone lifecycle. Drop the stale archive outcome so
      // the next retirement re-invokes archiveSession instead of trusting a historical `ok`.
      if (sess.status !== "closed" && sess.status !== "lost") {
        this.clearHostRetirementOutcome(input.host, input.sessionId);
      }
      if (input.title !== undefined && previousTitle !== sess.title) {
        this.storage.appendAudit({
          actorKind: "worker",
          actorId: "session:runtime",
          action: "session.title_updated",
          targetKind: "session",
          targetId: sess.sessionUid,
          decision: "allow",
          reason: `标题变更 ${JSON.stringify(previousTitle)} -> ${JSON.stringify(sess.title)}`,
          traceId: nextId("trace"),
          onBehalfOf: null,
          recordedBy: "runtime:session",
          delegationRef: null,
        });
      }
      return okResult(sess, [{ kind: "refresh_panel", scope: "projects" }]);
    } catch (err) {
      return errResult("SESSION_UPSERT_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  getSessionByHostId(host: string, hostSessionId: string): DomainResult<SessionView | null> {
    try {
      return okResult(this.storage.getSessionByHostId(host, hostSessionId));
    } catch (err) {
      return errResult("SESSION_READ_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  getSessionByUid(sessionUid: string): DomainResult<SessionView | null> {
    const clean = typeof sessionUid === "string" ? sessionUid.trim() : "";
    if (!clean) {
      return errResult("INVALID_SESSION_UID", "sessionUid is required");
    }
    try {
      return okResult(this.storage.getSessionByUid(clean));
    } catch (err) {
      return errResult("SESSION_READ_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  getHostSessionIdByUid(sessionUid: string): string | null {
    if (!sessionUid || sessionUid.trim().length === 0) return null;
    try {
      return this.storage.getHostSessionIdByUid(sessionUid.trim());
    } catch {
      return null;
    }
  }

  /**
   * v2.8 会话身份分级：把宿主（DSH 侧栏）的「已归档 / 空壳」可见性镜像到 `sf_sessions`。
   * 由 `syncExistingHostSessions` 每轮调用；返回是否命中根会话行。
   */
  markSessionHostFlags(
    hostSessionId: string,
    flags: { readonly archived?: boolean; readonly blank?: boolean },
  ): DomainResult<boolean> {
    const clean = typeof hostSessionId === "string" ? hostSessionId.trim() : "";
    if (clean.length === 0) {
      return errResult("INVALID_SESSION", "hostSessionId is required");
    }
    try {
      return okResult(this.storage.markSessionHostFlags(clean, flags));
    } catch (err) {
      return errResult("SESSION_HOST_FLAGS_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  listSessions(filter?: {
    readonly projectId?: string | null;
    readonly unassignedOnly?: boolean;
  }): DomainResult<readonly SessionView[]> {
    try {
      return okResult(this.storage.listSessions(filter));
    } catch (err) {
      return errResult("SESSION_LIST_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  listSessionsByBot(botId: string): DomainResult<readonly SessionView[]> {
    const cleanBotId = typeof botId === "string" ? botId.trim() : "";
    if (cleanBotId.length === 0) {
      return errResult("INVALID_BOT_ID", "BOT 标识不能为空");
    }
    try {
      return okResult(this.storage.listSessionsByBot(cleanBotId));
    } catch (err) {
      return errResult("BOT_SESSIONS_LIST_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  claimSessionToProject(
    sessionUid: string,
    projectId: string,
    streamId: string | null,
    actorId: string,
    options?: CallAttributionOptions,
  ): DomainResult<SessionView> {
    const attr = resolveAttributionEnvelope({
      actorKind: options?.actorKind ?? "human",
      actorId,
      recordedBy: "panel:sessions",
      override: options?.attribution,
    });
    try {
      const updated = this.storage.runControlTx(() => {
        const sess = this.storage.claimSessionToProject(sessionUid, projectId, streamId);
        if (!sess) return null;
        this.storage.appendEvent({
          type: "session.claimed",
          actor: { kind: attr.actorKind, id: attr.actorId },
          subject: { kind: "session", id: sessionUid },
          payload: { projectId, streamId },
          refs: [
            { kind: "session", id: sessionUid },
            { kind: "project", id: projectId },
          ],
          traceId: nextId("trace"),
        });
        return sess;
      });
      if (!updated) return errResult("CLAIM_FAILED", "Session or project not found");
      return okResult(updated, [{ kind: "refresh_panel", scope: "projects" }]);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.startsWith("PROJECT_ARCHIVED:")) {
        return errResult("PROJECT_ARCHIVED", msg.slice("PROJECT_ARCHIVED:".length).trim());
      }
      if (msg.startsWith("INVALID_STREAM:")) {
        return errResult("INVALID_STREAM", msg.slice("INVALID_STREAM:".length).trim());
      }
      if (msg.startsWith("PM_SESSION_STREAM_FORBIDDEN:")) {
        return errResult("PM_SESSION_STREAM_FORBIDDEN", msg.slice("PM_SESSION_STREAM_FORBIDDEN:".length).trim());
      }
      if (msg.startsWith("SESSION_ROLE_BOUND:")) {
        return errResult("SESSION_ROLE_BOUND", msg.slice("SESSION_ROLE_BOUND:".length).trim());
      }
      return errResult("CLAIM_FAILED", msg);
    }
  }

  /** Panel / Owner Gate ONLY (NOT exposed on `EngineForTools`). Detaches a session from its project back to unassigned pool. */
  unclaimSessionFromProject(
    sessionUid: string,
    actorId: string,
    options?: CallAttributionOptions,
  ): DomainResult<SessionView> {
    if (!sessionUid || sessionUid.trim().length === 0) {
      return errResult("INVALID_SESSION_UID", "会话标识不能为空");
    }
    const attr = resolveAttributionEnvelope({
      actorKind: options?.actorKind ?? "human",
      actorId,
      recordedBy: "panel:sessions",
      override: options?.attribution,
    });
    const attrCheck = validateAttributionEnvelope(attr);
    if (!attrCheck.ok) {
      return errResult("INVALID_ATTRIBUTION", attrCheck.reason ?? "四格归属留痕校验失败");
    }
    try {
      const updated = this.storage.runControlTx(() => {
        const prev = this.storage.getSessionByUid(sessionUid.trim());
        if (!prev) return null;
        const sess = this.storage.unclaimSessionFromProject(sessionUid.trim());
        if (!sess) return null;
        const traceId = nextId("trace");
        const evt = this.storage.appendEvent({
          type: "session.unclaimed",
          actor: { kind: attr.actorKind, id: attr.actorId },
          subject: { kind: "session", id: sess.sessionUid },
          payload: {
            previousProjectId: prev.projectId,
            previousProjectKey: prev.projectKey,
            previousStreamId: prev.streamId,
          },
          refs: [
            { kind: "session", id: sess.sessionUid },
            ...(prev.projectId ? [{ kind: "project", id: prev.projectId }] : []),
          ],
          traceId,
        });
        this.storage.appendAudit({
          actorKind: attr.actorKind,
          actorId: attr.actorId,
          action: "session.unclaimed",
          targetKind: "session",
          targetId: sess.sessionUid,
          decision: "allow",
          reason: prev.projectKey ? `unclaimed_from:${prev.projectKey}` : "owner_unclaimed_session",
          traceId,
          eventId: evt.eventId,
          onBehalfOf: attr.onBehalfOf,
          recordedBy: attr.recordedBy,
          delegationRef: attr.delegationRef,
        });
        return sess;
      });
      if (!updated) return errResult("SESSION_NOT_FOUND", `未找到会话：${sessionUid}`);
      return okResult(updated, [{ kind: "refresh_panel", scope: "projects" }]);
    } catch (err) {
      return errResult("UNCLAIM_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  switchSessionBot(
    sessionUid: string,
    botId: string,
    actorId: string,
    options?: CallAttributionOptions,
  ): DomainResult<SessionView> {
    const attr = resolveAttributionEnvelope({
      actorKind: options?.actorKind ?? "human",
      actorId,
      recordedBy: "panel:sessions",
      override: options?.attribution,
    });
    try {
      const updated = this.storage.runControlTx(() => {
        const sess = this.storage.switchSessionBot(sessionUid, botId);
        if (!sess) return null;
        this.storage.appendEvent({
          type: "session.bot_switched",
          actor: { kind: attr.actorKind, id: attr.actorId },
          subject: { kind: "session", id: sessionUid },
          payload: { botId, botName: sess.botName },
          refs: [
            { kind: "session", id: sessionUid },
            { kind: "bot", id: botId },
          ],
          traceId: nextId("trace"),
        });
        return sess;
      });
      if (!updated) return errResult("BOT_SWITCH_FAILED", "Session or active BOT not found");
      return okResult(updated, [{ kind: "refresh_panel", scope: "projects" }]);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.startsWith("SESSION_ROLE_BOUND:")) {
        return errResult("SESSION_ROLE_BOUND", msg.slice("SESSION_ROLE_BOUND:".length).trim());
      }
      return errResult("BOT_SWITCH_FAILED", msg);
    }
  }

  syncTimelineTree(params: {
    readonly dshSessionId: string;
    readonly dshTreeId: string;
    readonly treeTitle: string;
    readonly treeCreatedAt?: string | null;
    readonly treeUpdatedAt?: string | null;
    readonly tasks: readonly TimelineTaskInput[];
  }): DomainResult<TimelineLinkView> {
    try {
      const measured = measureAll(params.tasks).get(null)!;
      const link = this.storage.upsertTimelineLink({
        dshSessionId: params.dshSessionId,
        dshTreeId: params.dshTreeId,
        treeTitle: params.treeTitle,
        treeCreatedAt: params.treeCreatedAt,
        treeUpdatedAt: params.treeUpdatedAt,
        metrics: measured,
      });
      return okResult(link, [{ kind: "refresh_panel", scope: "projects" }]);
    } catch (err) {
      return errResult("TIMELINE_SYNC_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /** O-05: real `plugin:timeline/remove` handling — delete the tree link and reaggregate summary. */
  removeTimelineTree(params: {
    readonly dshSessionId: string;
    readonly dshTreeId: string;
  }): DomainResult<{ readonly removed: boolean }> {
    try {
      const removed = this.storage.removeTimelineTree({
        dshSessionId: params.dshSessionId,
        dshTreeId: params.dshTreeId,
      });
      return okResult(
        { removed },
        removed ? [{ kind: "refresh_panel", scope: "projects" }] : [],
      );
    } catch (err) {
      return errResult("TIMELINE_REMOVE_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  upsertPresence(params: {
    readonly sessionUid: string;
    readonly writeScopes?: readonly string[];
    readonly activeFiles?: readonly string[];
    readonly status?: "active" | "idle" | "ended";
  }): DomainResult<PresenceView> {
    try {
      const updated = this.storage.upsertPresence(params);
      if (!updated) return errResult("SESSION_NOT_FOUND", `Session not found: ${params.sessionUid}`);
      return okResult(updated, [{ kind: "refresh_panel", scope: "projects" }]);
    } catch (err) {
      return errResult("PRESENCE_UPSERT_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  checkSessionWriteScope(
    hostSessionId: string,
    targetPaths: readonly string[],
    options?: {
      /** Host-supplied realpath/relative resolver (`agent-scope-guard.ts`); the domain stays fs-free. */
      readonly resolvePath?: (rawPath: string, cwd: string | null) => string;
      readonly cwd?: string | null;
    },
  ): WriteScopeCheckResult {
    try {
      const sess = this.storage.getSessionByHostId("dsh", hostSessionId);
      if (!sess) return { allowed: true };
      const pres = this.storage.getPresenceBySession(sess.sessionUid);
      if (!pres || pres.writeScopes.length === 0) return { allowed: true };
      if (options?.resolvePath) {
        const cwd = options.cwd ?? sess.cwd ?? null;
        const resolvedScopes = pres.writeScopes.map((scope) => options.resolvePath!(scope, cwd));
        const resolvedTargets = targetPaths.map((target) => options.resolvePath!(target, cwd));
        return evaluateWriteScope(resolvedScopes, resolvedTargets);
      }
      return evaluateWriteScope(pres.writeScopes, targetPaths);
    } catch (err) {
      return {
        allowed: false,
        reason: `写域校验异常，按 fail-closed 原则拒绝：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  recordDiskEvidence(params: {
    readonly hostSessionId: string;
    readonly toolName: string;
    readonly paths: readonly string[];
    readonly isError: boolean;
  }): DomainResult<PresenceView | null> {
    if (params.isError || params.paths.length === 0) return okResult(null);
    try {
      const sess = this.storage.getSessionByHostId("dsh", params.hostSessionId);
      if (!sess) return okResult(null);
      const prev = this.storage.getPresenceBySession(sess.sessionUid);
      const dedup = new Set<string>();
      for (const p of prev?.activeFiles ?? []) {
        if (p) dedup.add(p);
      }
      for (const p of params.paths) {
        if (!p) continue;
        dedup.delete(p);
        dedup.add(p);
      }
      const uniqueFiles = [...dedup];
      const mergedFiles =
        uniqueFiles.length > MAX_ACTIVE_FILES
          ? uniqueFiles.slice(uniqueFiles.length - MAX_ACTIVE_FILES)
          : uniqueFiles;
      const updated = this.storage.upsertPresence({
        sessionUid: sess.sessionUid,
        activeFiles: mergedFiles,
        status: "active",
      });
      return okResult(updated);
    } catch (err) {
      return errResult("DISK_EVIDENCE_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  listPresence(projectId?: string | null): DomainResult<{
    readonly entries: readonly PresenceView[];
    readonly overlaps: readonly ScopeOverlapWarning[];
  }> {
    try {
      const entries = this.storage.listPresence(projectId);
      return okResult({
        entries,
        overlaps: detectScopeOverlaps(entries),
      });
    } catch (err) {
      return errResult("PRESENCE_LIST_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  createRoom(
    projectId: string | null,
    name: string,
    topic: string,
    actorId: string,
    options?: CallAttributionOptions,
  ): DomainResult<RoomView> {
    if (!name || name.trim().length === 0) {
      return errResult("INVALID_ROOM_NAME", "Room name is required");
    }
    const attr = resolveAttributionEnvelope({
      actorKind: options?.actorKind ?? "human",
      actorId,
      recordedBy: "panel:rooms",
      override: options?.attribution,
    });
    try {
      const room = this.storage.runControlTx(() => {
        const rm = this.storage.createRoom(projectId, name, topic, attr.actorId);
        this.storage.appendEvent({
          type: "room.created",
          actor: { kind: attr.actorKind, id: attr.actorId },
          subject: { kind: "room", id: rm.roomId },
          payload: { name: rm.name, topic: rm.topic, projectId },
          refs: [
            { kind: "room", id: rm.roomId },
            ...(projectId ? [{ kind: "project", id: projectId }] : []),
          ],
          traceId: nextId("trace"),
        });
        return rm;
      });
      return okResult(room, [{ kind: "refresh_panel", scope: "projects" }]);
    } catch (err) {
      return errResult("ROOM_CREATE_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  listRooms(projectId?: string | null): DomainResult<readonly RoomView[]> {
    try {
      return okResult(this.storage.listRooms(projectId));
    } catch (err) {
      return errResult("ROOM_LIST_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  getRoomById(roomId: string): DomainResult<RoomView | null> {
    if (!roomId || roomId.trim().length === 0) {
      return errResult("INVALID_ROOM_ID", "Room ID is required");
    }
    try {
      return okResult(this.storage.getRoomById(roomId.trim()));
    } catch (err) {
      return errResult("ROOM_GET_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  postRoomMessage(input: PostRoomMessageInput): DomainResult<RoomMessageView> {
    if (!input.body || input.body.trim().length === 0) {
      return errResult("EMPTY_MESSAGE", "Message body cannot be empty");
    }
    try {
      const msg = this.storage.postRoomMessage(input);
      if (!msg) return errResult("ROOM_NOT_FOUND", `Room not found: ${input.roomId}`);
      const effects: Effect[] = [{ kind: "refresh_panel", scope: "projects" }];
      if (
        input.dispatch !== false
        && msg.deliveryStatus !== "skipped"
        && !msg.mentions.includes("none")
      ) {
        const room = this.storage.getRoomById(msg.roomId);
        if (room && room.projectId !== null) {
          effects.push({
            kind: "dispatch_steering_message",
            roomId: msg.roomId,
            messageId: msg.messageId,
            projectId: room.projectId,
          });
        }
      }
      return okResult(msg, effects);
    } catch (err) {
      return errResult("ROOM_POST_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  listRoomMessages(
    roomId: string,
    limit?: number,
    options?: { readonly threadId?: string | null },
  ): DomainResult<readonly RoomMessageView[]> {
    try {
      return okResult(this.storage.listRoomMessages(roomId, limit, options));
    } catch (err) {
      return errResult("ROOM_MESSAGES_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * Wave2 outbox reconciliation (panel/host only — never exposed on `EngineForTools`): list room
   * messages committed as `pending` before `createdBefore` so the host can re-dispatch the durable
   * signal after a crash between the DB commit and the in-memory outbox flush.
   */
  listPendingRoomMessages(
    limit?: number,
    createdBefore?: string,
  ): DomainResult<readonly RoomMessageView[]> {
    try {
      const list = this.storage.listPendingRoomMessages;
      if (typeof list !== "function") return okResult([]);
      return okResult(list.call(this.storage, limit, createdBefore));
    } catch (err) {
      return errResult("ROOM_PENDING_LIST_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * v2.10: attach resolved "go to conversation" links to a batch of steering messages.
   * One batch lookup per request (no N+1); archived/missing sessions come back `available:false`.
   * Panel-only method (never exposed to `EngineForTools`).
   */
  attachRoomSessionLinks(
    messages: readonly RoomMessageView[],
    archivedHostIds?: ReadonlySet<string>,
  ): DomainResult<readonly RoomMessageView[]> {
    try {
      const query = collectRoomSessionLinkQuery(messages);
      const sessions = query.sessionUids.length || query.hostSessionIds.length
        ? this.storage.listSessionsForLinks(query)
        : [];
      return okResult(attachRoomSessionLinks(messages, sessions, archivedHostIds));
    } catch (err) {
      return errResult("ROOM_SESSION_LINKS_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  getRoomSteeringHopStats(
    roomId: string,
    threadId?: string | null,
    beforeMessageId?: string | null,
  ): DomainResult<RoomSteeringHopStats> {
    if (!roomId || roomId.trim().length === 0) {
      return errResult("INVALID_ROOM_ID", "Room ID is required");
    }
    try {
      return okResult(
        this.storage.getRoomSteeringHopStats(roomId.trim(), threadId ?? null, beforeMessageId ?? null),
      );
    } catch (err) {
      return errResult("ROOM_HOP_STATS_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  getRoomMessage(messageId: string): DomainResult<RoomMessageView | null> {
    if (!messageId || messageId.trim().length === 0) {
      return errResult("INVALID_MESSAGE_ID", "Message ID is required");
    }
    try {
      return okResult(this.storage.getRoomMessage(messageId.trim()));
    } catch (err) {
      return errResult("ROOM_MESSAGE_GET_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  updateRoomMessageDelivery(
    messageId: string,
    deliveryStatus: RoomMessageDeliveryStatus,
    deliveryDetail: Record<string, unknown>,
  ): DomainResult<RoomMessageView> {
    if (!messageId || messageId.trim().length === 0) {
      return errResult("INVALID_MESSAGE_ID", "Message ID is required");
    }
    try {
      const updated = this.storage.updateRoomMessageDelivery(messageId.trim(), deliveryStatus, deliveryDetail);
      if (!updated) return errResult("MESSAGE_NOT_FOUND", `Room message not found: ${messageId}`);
      return okResult(updated, [{ kind: "refresh_panel", scope: "projects" }]);
    } catch (err) {
      return errResult("ROOM_DELIVERY_UPDATE_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  // ── M1 Governance: Project Role Memberships & Human-Gated Goal Proposals ──

  listProjectMemberships(
    projectKeyOrId: string,
    options?: { readonly includeInactive?: boolean },
  ): DomainResult<readonly ProjectMembershipView[]> {
    if (!projectKeyOrId || projectKeyOrId.trim().length === 0) {
      return errResult("INVALID_PROJECT_KEY", "项目标识不能为空");
    }
    try {
      return okResult(this.storage.listProjectMemberships(projectKeyOrId.trim(), options));
    } catch (err) {
      return errResult("MEMBERSHIP_LIST_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  findMembershipsBySessionUid(sessionUid: string): DomainResult<readonly ProjectMembershipView[]> {
    if (!sessionUid || sessionUid.trim().length === 0) {
      return okResult([]);
    }
    try {
      return okResult(this.storage.findMembershipsBySessionUid(sessionUid.trim()));
    } catch (err) {
      return errResult("MEMBERSHIP_LOOKUP_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * v3.1 — unified three-factor validation for every role provisioning entry
   * (Bot + explicit session title + role; leader also requires a stream).
   * Performs zero writes. `sessionUid` is optional here because the dispatcher orchestrator
   * spawns a native session first; all commit paths then call `provisionProjectRole` with it.
   */
  validateProjectRoleProvision(
    params: {
      readonly projectKey?: string | null;
      readonly projectId?: string | null;
      readonly botId?: string | null;
      readonly role?: string | null;
      readonly streamId?: string | null;
      readonly sessionTitle?: string | null;
      readonly sessionUid?: string | null;
      readonly seatIntent?: "reuse-slot" | "new-seat" | null;
    },
  ): DomainResult<NormalizedProjectRoleProvision & { readonly projectId: string; readonly projectKey: string; readonly session: SessionView | null }> {
    const draft = validateProjectRoleProvisionDraft(params);
    if (!draft.ok) return errResult(draft.code, draft.message);
    const v = draft.value;
    const lookup = (params.projectKey ?? params.projectId ?? "").trim();
    if (!lookup) return errResult("INVALID_PROJECT_KEY", "项目标识不能为空");
    const detailRes = this.getProjectDetail(lookup);
    if (!detailRes.ok) return errResult(detailRes.code, detailRes.message);
    const detail = detailRes.data;
    const projectId = detail.project.projectId;

    const bot = this.storage.getBotDetail(v.botId);
    if (!bot) return errResult("BOT_NOT_FOUND", `BOT "${v.botId}" 不存在`);
    if (bot.status === "retired") return errResult("BOT_RETIRED", `BOT「${bot.name}」已退役，不能指派项目岗位`);
    if (isToolCarrier(bot)) {
      return errResult(
        "TOOL_CARRIER_ROLE_FORBIDDEN",
        `BOT「${bot.name}」是工具载体，不能指派项目岗位（pm / leader / worker）`,
      );
    }

    if (v.role !== "pm" && v.streamId) {
      const stream = detail.streams.find((s) => s.streamId === v.streamId && s.status === "active");
      if (!stream) return errResult("STREAM_NOT_FOUND", `工作线 "${v.streamId}" 不存在、不属于该项目或已归档`);
    }

    let session: SessionView | null = null;
    if (v.sessionUid) {
      const sessRes = this.getSessionByUid(v.sessionUid);
      if (!sessRes.ok || !sessRes.data) return errResult("SESSION_NOT_FOUND", `会话 "${v.sessionUid}" 不存在`);
      session = sessRes.data;
      if (session.host !== "dsh") return errResult("SESSION_NOT_FOUND", "目标会话不是可见的 DSH 根会话");
      if (session.botId !== v.botId) {
        return errResult("SESSION_BOT_MISMATCH", `该会话属于其他 BOT（${session.botName || session.botId}），不能绑定到此岗位`);
      }
      if (session.projectId !== null && session.projectId !== projectId) {
        return errResult("SESSION_PROJECT_CONFLICT", "该会话已归属其他项目，不能绑定到当前项目岗位");
      }
      if (session.status === "closed") return errResult("SESSION_CLOSED", "该会话已关闭，不能绑定到岗位");
      if (session.hostArchived === true) return errResult("SESSION_ARCHIVED", "该会话已归档，不能绑定到岗位");

      const before = this.storage.listProjectMemberships(projectId);
      const slot = before.find((m) =>
        v.role === "pm"
          ? m.role === "pm"
          : v.role === "leader"
            ? m.role === "leader" && m.streamId === v.streamId
            : m.role === "worker" && m.botId === v.botId && (m.streamId ?? null) === (v.streamId ?? null),
      );
      const occupants = this.storage.findMembershipsBySessionUid(v.sessionUid);
      const foreign = occupants.find((o) =>
        o.projectId !== projectId ||
        // A worker seat is identified by its own session + seat profile: re-submitting a session
        // already bound to this partner/stream hits itself even when several worker seats coexist.
        (v.role === "worker"
          ? !(o.role === "worker" && o.botId === v.botId && (o.streamId ?? null) === (v.streamId ?? null))
          : o.membershipId !== slot?.membershipId),
      );
      if (foreign) {
        return errResult(
          "SESSION_ALREADY_BOUND",
          `该会话已绑定到岗位 ${foreign.membershipId}（${foreign.botName} · ${foreign.role}），请先解除或选择其他会话`,
        );
      }
      // Ordinary worker assignment must not guess between several sibling seats when the target
      // session is not already one of them. The explicit quick-new intent is unaffected.
      const selfWorkerOccupant = v.role === "worker" && occupants.some((o) =>
        o.projectId === projectId
          && o.role === "worker" && o.botId === v.botId && (o.streamId ?? null) === (v.streamId ?? null),
      );
      if (v.role === "worker" && params.seatIntent !== "new-seat" && !selfWorkerOccupant) {
        const activeWorkers = before.filter(
          (m) => m.role === "worker" && m.botId === v.botId && (m.streamId ?? null) === (v.streamId ?? null),
        );
        if (activeWorkers.length > 1) {
          return errResult(
            "ROLE_SLOT_AMBIGUOUS",
            `同一伙伴在该项目/工作线已有 ${activeWorkers.length} 个执行成员席位，无法唯一确定要改绑的席位；请明确选择具体席位或使用快速新建`,
          );
        }
      }
    }

    return okResult({
      ...v,
      projectId,
      projectKey: detail.project.key,
      session,
    });
  }

  /**
   * v3.1 — unified engine commit entry for project role provisioning.
   * Requires a bound `sessionUid` (the dispatcher orchestrator spawns or resolves it first and
   * compensates the session on failure). Atomically upserts the membership, attaches the session
   * (project/stream/title), writes the event + four-cell audit, and retires the replaced session.
   */
  provisionProjectRole(
    params: AssignProjectRoleInput & CallAttributionOptions,
  ): DomainResult<ProjectMembershipView> {
    const check = this.validateProjectRoleProvision(params);
    if (!check.ok) return errResult(check.code, check.message);
    const v = check.data;
    const session = v.session;
    if (!v.sessionUid || !session) {
      return errResult(
        "SESSION_REQUIRED",
        "指派岗位必须同时绑定原生会话：请提供 sessionTitle 并由统一 provisioning 拉起新会话，或选择已有会话",
      );
    }
    const attr = resolveAttributionEnvelope({
      actorKind: params.actorKind ?? "human",
      actorId: params.assignedBy || "owner",
      recordedBy: params.actorKind === "bot" ? "tool:assign_project_role" : "panel:projects",
      override: params.attribution,
    });
    const attrCheck = validateAttributionEnvelope(attr);
    if (!attrCheck.ok) {
      return errResult("INVALID_ATTRIBUTION", attrCheck.reason ?? "四格归属留痕校验失败");
    }
    // Internal quick-new-session intent: a freshly spawned worker gets its own seat; ordinary
    // provisioning keeps the legacy slot-rebind semantics and PM/leader uniqueness.
    const independentWorkerSeat = params.seatIntent === "new-seat" && v.role === "worker";
    try {
      const before = this.storage.listProjectMemberships(v.projectId);
      let prevSlot: ProjectMembershipView | undefined;
      if (!independentWorkerSeat) {
        if (v.role === "worker") {
          const activeWorkers = before.filter(
            (m) => m.role === "worker" && m.botId === v.botId && (m.streamId ?? null) === (v.streamId ?? null),
          );
          const selfSeat = activeWorkers.find((m) => m.sessionUid === v.sessionUid);
          if (selfSeat) {
            // Re-submitting an already bound session hits its own seat, never a sibling.
            prevSlot = selfSeat;
          } else if (activeWorkers.length > 1) {
            // Should already be rejected by validation; keep the commit path fail-closed.
            return errResult(
              "ROLE_SLOT_AMBIGUOUS",
              `同一伙伴在该项目/工作线已有 ${activeWorkers.length} 个执行成员席位，无法唯一确定要改绑的席位；请明确选择具体席位或使用快速新建`,
            );
          } else {
            // 0 seats => insert new seat (legacy); 1 seat => legacy single-seat rebind.
            prevSlot = activeWorkers[0];
          }
        } else {
          // PM / leader slot logic is intentionally unchanged.
          prevSlot = before.find((m) =>
            v.role === "pm"
              ? m.role === "pm"
              : m.role === "leader" && m.streamId === v.streamId,
          );
        }
      }
      const prevSessionUid = prevSlot?.sessionUid && prevSlot.sessionUid !== v.sessionUid ? prevSlot.sessionUid : null;

      const assigned = this.storage.runControlTx(() => {
        const member = this.storage.assignProjectRole({
          projectKey: v.projectKey,
          botId: v.botId,
          role: v.role,
          streamId: v.streamId,
          sessionUid: v.sessionUid,
          sessionTitle: v.sessionTitle,
          presetId: params.presetId,
          title: params.title,
          assignedBy: attr.actorId,
          ...(independentWorkerSeat ? { seatIntent: "new-seat" as const } : {}),
        });
        if (!member) return null;
        // Attach the session to the role's project/stream and pin the explicit title in the same tx.
        const attached = this.storage.upsertSession({
          host: session.host,
          sessionId: session.sessionId,
          botId: v.botId,
          projectId: v.projectId,
          streamId: v.streamId,
          title: v.sessionTitle,
          status: session.status,
          skipAutoMatch: true,
        });
        if (!attached) return null;
        const traceId = nextId("trace");
        const evt = this.storage.appendEvent({
          type: "project.role_assigned",
          actor: { kind: attr.actorKind, id: attr.actorId },
          subject: { kind: "project_membership", id: member.membershipId },
          payload: {
            projectId: member.projectId,
            streamId: member.streamId,
            botId: member.botId,
            role: member.role,
            presetId: member.presetId,
            sessionUid: member.sessionUid,
            sessionTitle: v.sessionTitle,
          },
          refs: [
            { kind: "project", id: member.projectId },
            { kind: "bot", id: member.botId },
            ...(member.streamId ? [{ kind: "stream", id: member.streamId }] : []),
          ],
          traceId,
        });
        this.storage.appendAudit({
          actorKind: attr.actorKind,
          actorId: attr.actorId,
          action: "project.role.assign",
          targetKind: "project_membership",
          targetId: member.membershipId,
          decision: "allow",
          reason: `role=${member.role},bot=${member.botId},sessionTitle=${v.sessionTitle}`,
          traceId,
          eventId: evt.eventId,
          onBehalfOf: attr.onBehalfOf,
          recordedBy: attr.recordedBy,
          delegationRef: attr.delegationRef,
        });
        return member;
      });
      if (!assigned) return errResult("PROJECT_NOT_FOUND", `未找到项目：${params.projectKey}`);
      // v3.1 P1-1b: successful role binding is an explicit reuse of this session.
      this.clearHostRetirementOutcomeForSessionUid(v.sessionUid);
      if (prevSessionUid) this.retireRoleSessionIfUnbound(prevSessionUid, "membership_rebound");
      return okResult(assigned, [{ kind: "refresh_panel", scope: "projects" }]);
    } catch (err) {
      return mapRoleProvisionError(err);
    }
  }

  /** Back-compat entry: every assign now passes the unified three-factor provisioning gate. */
  assignProjectRole(
    params: AssignProjectRoleInput & CallAttributionOptions,
  ): DomainResult<ProjectMembershipView> {
    return this.provisionProjectRole(params);
  }

  /**
   * v3.1 compensation/invariant helper: closes a role session that no active membership binds
   * any more and detaches it from its project (never leaves an active roster-less project session).
   *
   * v3.1 P1-1: also kicks off the host-side retirement hook (`workspaceRegistry.archiveSession`)
   * synchronously before returning, while persisting the local tombstone first. The hook is async:
   * callers that must wait for host completion use `waitForHostSessionRetirement(sessionUid)` or
   * `flushHostRetirements()`; `getHostSessionRetirement(sessionUid)` exposes the last/pending outcome.
   * A host-archive failure never rolls back the local tombstone (still closed + detached + guarded).
   */
  retireRoleSessionIfUnbound(sessionUid: string, reason: string = "role_session_retired"): boolean {
    const clean = typeof sessionUid === "string" ? sessionUid.trim() : "";
    if (!clean) return false;
    try {
      const sessRes = this.getSessionByUid(clean);
      if (!sessRes.ok || !sessRes.data) return false;
      const sess = sessRes.data;
      const stillBound = this.storage.findMembershipsBySessionUid(clean);
      if (stillBound.length > 0) return false;
      this.storage.upsertSession({
        host: sess.host,
        sessionId: sess.sessionId,
        botId: sess.botId,
        projectId: null,
        streamId: null,
        status: "closed",
        closeReason: reason,
        skipAutoMatch: true,
      });
      // Event + audit trail for the local tombstone (best effort: retirement already persisted).
      try {
        const traceId = nextId("trace");
        const evt = this.storage.appendEvent({
          type: "project.role_session_retired",
          actor: { kind: "plugin", id: "role-retirement" },
          subject: { kind: "session", id: clean },
          payload: {
            sessionUid: clean,
            host: sess.host,
            hostSessionId: sess.sessionId,
            reason,
            previousStatus: sess.status,
            previousProjectId: sess.projectId,
            previousStreamId: sess.streamId,
          },
          refs: [
            { kind: "session", id: clean },
            ...(sess.projectId ? [{ kind: "project", id: sess.projectId }] : []),
          ],
          traceId,
        });
        this.storage.appendAudit({
          actorKind: "plugin",
          actorId: "role-retirement",
          action: "project.role_session.retire",
          targetKind: "session",
          targetId: clean,
          decision: "allow",
          reason: `reason=${reason};hostSessionId=${sess.sessionId}`,
          traceId,
          eventId: evt.eventId,
          onBehalfOf: null,
          recordedBy: "runtime:role-retirement",
          delegationRef: null,
        });
      } catch {
        /* audit is best-effort; local closed state already committed */
      }
      this.startHostRetirement(sess, clean, reason);
      return true;
    } catch {
      return false;
    }
  }

  private writeHostRetireAudit(outcome: RoleSessionHostRetireOutcome): void {
    try {
      this.storage.appendAudit({
        actorKind: "plugin",
        actorId: "role-retirement",
        action: "project.role_session.host_archive",
        targetKind: "session",
        targetId: outcome.sessionUid,
        decision: outcome.ok ? "allow" : "deny",
        reason:
          `hostSessionId=${outcome.hostSessionId ?? ""};status=${outcome.status};reason=${outcome.reason}`
          + (outcome.error ? `;error=${outcome.error}` : ""),
        traceId: nextId("trace"),
        onBehalfOf: null,
        recordedBy: "runtime:role-retirement",
        delegationRef: null,
      });
    } catch {
      /* audit is best-effort; the outcome remains readable through getHostSessionRetirement */
    }
  }

  /** Drops the last host-archive outcome for one host session (audit rows stay untouched). */
  private clearHostRetirementOutcome(host: string, hostSessionId: string): void {
    const clean = typeof hostSessionId === "string" ? hostSessionId.trim() : "";
    if (!clean) return;
    this.hostRetireOutcomes.delete(`${host}:${clean}`);
  }

  /**
   * v3.1 P1-1b: once a retired session is explicitly re-bound / revived, its previous archive
   * outcome belongs to the old lifecycle and must not leak into the next retirement.
   */
  private clearHostRetirementOutcomeForSessionUid(sessionUid: string | null | undefined): void {
    const clean = typeof sessionUid === "string" ? sessionUid.trim() : "";
    if (!clean) return;
    try {
      const sess = this.storage.getSessionByUid(clean);
      if (sess) this.clearHostRetirementOutcome(sess.host, sess.sessionId);
    } catch {
      /* best effort: a missing row cannot hold a host-archive outcome */
    }
  }

  /**
   * Fires the injected host hook synchronously (so the host archive is initiated before
   * `retireRoleSessionIfUnbound` returns), tracks its promise, and records a testable outcome.
   * Never throws: a synchronous or asynchronous hook failure becomes status `failed`.
   */
  private startHostRetirement(session: SessionView, sessionUid: string, reason: string): void {
    const hostSessionId = typeof session.sessionId === "string" ? session.sessionId.trim() : "";
    const key = `${session.host}:${hostSessionId}`;
    const base = {
      sessionUid,
      host: session.host,
      hostSessionId: hostSessionId || null,
      reason,
    };
    if (session.host !== "dsh" || !hostSessionId) {
      this.hostRetireOutcomes.set(key, {
        ...base,
        at: nowIso(),
        status: "skipped",
        ok: true,
        error: null,
      });
      return;
    }
    // One archive attempt per key at a time. A completed outcome (including `archived`/`missing`)
    // never short-circuits a later retirement: the host session may have been unarchived and
    // reused in between, so archiveSession is invoked again (it is idempotent on the host side).
    if (this.hostRetireTasks.has(key)) return;
    const hook = this.retireHostSession;
    if (typeof hook !== "function") {
      const outcome: RoleSessionHostRetireOutcome = {
        ...base,
        at: nowIso(),
        status: "unavailable",
        ok: false,
        error: "host retirement hook not configured",
      };
      this.hostRetireOutcomes.set(key, outcome);
      this.writeHostRetireAudit(outcome);
      return;
    }
    this.hostRetireOutcomes.set(key, { ...base, at: nowIso(), status: "pending", ok: false, error: null });
    let raw: Promise<unknown> | unknown;
    try {
      raw = hook(hostSessionId, reason);
    } catch (err) {
      const outcome: RoleSessionHostRetireOutcome = {
        ...base,
        at: nowIso(),
        status: "failed",
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
      this.hostRetireOutcomes.set(key, outcome);
      this.writeHostRetireAudit(outcome);
      return;
    }
    const task = (async (): Promise<RoleSessionHostRetireOutcome> => {
      try {
        const resolved = await raw;
        let status: RoleSessionHostRetireStatus = "archived";
        let detail: string | null = null;
        if (resolved && typeof resolved === "object") {
          const rec = resolved as { readonly status?: unknown; readonly detail?: unknown };
          if (
            rec.status === "archived"
            || rec.status === "already_archived"
            || rec.status === "missing"
            || rec.status === "unavailable"
          ) {
            status = rec.status;
          }
          if (typeof rec.detail === "string" && rec.detail.trim().length > 0) detail = rec.detail.trim();
        }
        const ok = status === "archived" || status === "already_archived" || status === "missing";
        const outcome: RoleSessionHostRetireOutcome = {
          ...base,
          at: nowIso(),
          status,
          ok,
          error: ok ? (status === "missing" ? detail : null) : (detail ?? `host archive ${status}`),
        };
        this.hostRetireOutcomes.set(key, outcome);
        this.writeHostRetireAudit(outcome);
        return outcome;
      } catch (err) {
        const outcome: RoleSessionHostRetireOutcome = {
          ...base,
          at: nowIso(),
          status: "failed",
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
        this.hostRetireOutcomes.set(key, outcome);
        this.writeHostRetireAudit(outcome);
        return outcome;
      } finally {
        this.hostRetireTasks.delete(key);
      }
    })();
    this.hostRetireTasks.set(key, task);
  }

  /**
   * Awaits the host-archive attempt started by `retireRoleSessionIfUnbound` for this session uid.
   * Resolves with the final outcome, or null when the session was never retired/does not exist.
   * Never rejects (hook failures resolve as status `failed`).
   */
  async waitForHostSessionRetirement(sessionUid: string): Promise<RoleSessionHostRetireOutcome | null> {
    const clean = typeof sessionUid === "string" ? sessionUid.trim() : "";
    if (!clean) return null;
    try {
      const sess = this.storage.getSessionByUid(clean);
      if (!sess) return null;
      const key = `${sess.host}:${sess.sessionId}`;
      const task = this.hostRetireTasks.get(key);
      if (task) {
        try {
          return await task;
        } catch {
          return this.hostRetireOutcomes.get(key) ?? null;
        }
      }
      return this.hostRetireOutcomes.get(key) ?? null;
    } catch {
      return null;
    }
  }

  /** Synchronous view of the last/pending host-retirement outcome (status `pending` while in flight). */
  getHostSessionRetirement(sessionUid: string): RoleSessionHostRetireOutcome | null {
    const clean = typeof sessionUid === "string" ? sessionUid.trim() : "";
    if (!clean) return null;
    try {
      const sess = this.storage.getSessionByUid(clean);
      if (!sess) return null;
      return this.hostRetireOutcomes.get(`${sess.host}:${sess.sessionId}`) ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Awaits every in-flight host-archive attempt (draining tasks spawned while waiting) and
   * returns their outcomes. Never rejects, so callers can await completion before responding
   * without risking a rollback on archive failure.
   */
  async flushHostRetirements(): Promise<readonly RoleSessionHostRetireOutcome[]> {
    const results: RoleSessionHostRetireOutcome[] = [];
    const seen = new Set<Promise<RoleSessionHostRetireOutcome>>();
    for (let round = 0; round < 8 && this.hostRetireTasks.size > 0; round += 1) {
      const batch = [...this.hostRetireTasks.values()].filter((p) => !seen.has(p));
      if (batch.length === 0) break;
      for (const p of batch) seen.add(p);
      const settled = await Promise.allSettled(batch);
      for (const s of settled) {
        if (s.status === "fulfilled") results.push(s.value);
      }
    }
    return results;
  }

  /** v3.1 compensation: hard-deletes a just-created stream when leader provisioning fails. */
  rollbackStreamProvision(projectKey: string, streamId: string): boolean {
    try {
      return this.storage.runControlTx(() => this.storage.deleteStream(projectKey, streamId));
    } catch {
      return false;
    }
  }

  /** v3.1 compensation: hard-deletes a just-created project when PM provisioning fails. */
  rollbackProjectProvision(projectKeyOrId: string, actorId: string = "owner"): boolean {
    try {
      const removed = this.storage.runControlTx(() => this.storage.deleteProject(projectKeyOrId));
      if (!removed) return false;
      this.storage.appendAudit({
        actorKind: "plugin",
        actorId,
        action: "project.provision.rollback",
        targetKind: "project",
        targetId: removed.projectId,
        decision: "allow",
        reason: `pm_provision_failed:${removed.key}`,
        traceId: nextId("trace"),
        onBehalfOf: null,
        recordedBy: "runtime:brand-provision-compensation",
        delegationRef: null,
      });
      return true;
    } catch {
      return false;
    }
  }

  bindMembershipSession(
    membershipId: string,
    sessionUid: string | null,
    actorId: string = "system",
    options?: CallAttributionOptions,
  ): DomainResult<ProjectMembershipView> {
    if (!membershipId || membershipId.trim().length === 0) {
      return errResult("INVALID_MEMBERSHIP_ID", "岗位标识不能为空");
    }
    const attr = resolveAttributionEnvelope({
      actorKind: options?.actorKind ?? "plugin",
      actorId,
      recordedBy: "runtime:membership_session_bind",
      override: options?.attribution,
    });
    try {
      const updated = this.storage.runControlTx(() => {
        const member = this.storage.bindMembershipSession(membershipId.trim(), sessionUid);
        if (!member) return null;
        const traceId = nextId("trace");
        const evt = this.storage.appendEvent({
          type: "project.membership_session_bound",
          actor: { kind: attr.actorKind, id: attr.actorId },
          subject: { kind: "project_membership", id: member.membershipId },
          payload: {
            projectId: member.projectId,
            role: member.role,
            sessionUid: member.sessionUid,
          },
          refs: [
            { kind: "project", id: member.projectId },
            ...(member.sessionUid ? [{ kind: "session", id: member.sessionUid }] : []),
          ],
          traceId,
        });
        this.storage.appendAudit({
          actorKind: attr.actorKind,
          actorId: attr.actorId,
          action: "project.membership.bind_session",
          targetKind: "project_membership",
          targetId: member.membershipId,
          decision: "allow",
          reason: member.sessionUid ? `bound:${member.sessionUid}` : "unbound_session",
          traceId,
          eventId: evt.eventId,
          onBehalfOf: attr.onBehalfOf,
          recordedBy: attr.recordedBy,
          delegationRef: attr.delegationRef,
        });
        return member;
      });
      if (!updated) return errResult("MEMBERSHIP_NOT_FOUND", `未找到岗位记录：${membershipId}`);
      // v3.1 P1-1b: an explicit membership re-bind clears the previous host-archive outcome;
      // persisted audit rows remain the historical record.
      this.clearHostRetirementOutcomeForSessionUid(updated.sessionUid);
      return okResult(updated, [{ kind: "refresh_panel", scope: "projects" }]);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      for (const code of [
        "MEMBERSHIP_INACTIVE",
        "SESSION_BOT_MISMATCH",
        "SESSION_PROJECT_CONFLICT",
        "SESSION_ALREADY_BOUND",
        "SESSION_NOT_FOUND",
      ]) {
        if (msg.startsWith(`${code}:`)) {
          return errResult(code, msg.slice(code.length + 1).trim());
        }
      }
      return errResult("MEMBERSHIP_BIND_FAILED", msg);
    }
  }

  removeProjectMembership(
    projectKeyOrId: string,
    membershipId: string,
    actorId: string,
    options?: CallAttributionOptions,
  ): DomainResult<{ readonly removed: boolean }> {
    if (!projectKeyOrId || projectKeyOrId.trim().length === 0) {
      return errResult("INVALID_PROJECT_KEY", "项目标识不能为空");
    }
    if (!membershipId || membershipId.trim().length === 0) {
      return errResult("INVALID_MEMBERSHIP_ID", "岗位标识不能为空");
    }
    const attr = resolveAttributionEnvelope({
      actorKind: options?.actorKind ?? "human",
      actorId,
      recordedBy: "panel:projects",
      override: options?.attribution,
    });
    const attrCheck = validateAttributionEnvelope(attr);
    if (!attrCheck.ok) {
      return errResult("INVALID_ATTRIBUTION", attrCheck.reason ?? "四格归属留痕校验失败");
    }
    try {
      const beforeRemove = this.storage.getProjectMembership(membershipId.trim());
      const removed = this.storage.runControlTx(() => {
        const existing = this.storage.getProjectMembership(membershipId.trim());
        const ok = this.storage.removeProjectMembership(projectKeyOrId.trim(), membershipId.trim());
        if (!ok) return false;
        const traceId = nextId("trace");
        const evt = this.storage.appendEvent({
          type: "project.membership_removed",
          actor: { kind: attr.actorKind, id: attr.actorId },
          subject: { kind: "project_membership", id: membershipId.trim() },
          payload: {
            projectKey: projectKeyOrId.trim(),
            role: existing?.role ?? null,
            botId: existing?.botId ?? null,
          },
          refs: [
            { kind: "project_membership", id: membershipId.trim() },
            ...(existing ? [{ kind: "project", id: existing.projectId }] : []),
          ],
          traceId,
        });
        this.storage.appendAudit({
          actorKind: attr.actorKind,
          actorId: attr.actorId,
          action: "project.membership.remove",
          targetKind: "project_membership",
          targetId: membershipId.trim(),
          decision: "allow",
          reason: "membership_deactivated",
          traceId,
          eventId: evt.eventId,
          onBehalfOf: attr.onBehalfOf,
          recordedBy: attr.recordedBy,
          delegationRef: attr.delegationRef,
        });
        return true;
      });
      if (!removed) return errResult("MEMBERSHIP_NOT_FOUND", `未找到岗位记录：${membershipId}`);
      if (beforeRemove?.sessionUid) this.retireRoleSessionIfUnbound(beforeRemove.sessionUid, "membership_removed");
      return okResult({ removed: true }, [{ kind: "refresh_panel", scope: "projects" }]);
    } catch (err) {
      return errResult("MEMBERSHIP_REMOVE_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  listGoalProposals(
    projectKeyOrId: string,
    status?: GoalProposalStatus,
  ): DomainResult<readonly GoalProposalView[]> {
    if (!projectKeyOrId || projectKeyOrId.trim().length === 0) {
      return errResult("INVALID_PROJECT_KEY", "项目标识不能为空");
    }
    try {
      return okResult(this.storage.listGoalProposals(projectKeyOrId.trim(), status));
    } catch (err) {
      return errResult("GOAL_PROPOSAL_LIST_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  getGoalProposal(proposalId: string): DomainResult<GoalProposalView> {
    if (!proposalId || proposalId.trim().length === 0) {
      return errResult("INVALID_PROPOSAL_ID", "草案标识不能为空");
    }
    try {
      const prop = this.storage.getGoalProposal(proposalId.trim());
      if (!prop) return errResult("PROPOSAL_NOT_FOUND", `未找到目标变更草案：${proposalId}`);
      return okResult(prop);
    } catch (err) {
      return errResult("GOAL_PROPOSAL_GET_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  proposeGoalChange(
    params: CreateGoalProposalInput & CallAttributionOptions,
  ): DomainResult<GoalProposalView> {
    if (!params.projectKey || params.projectKey.trim().length === 0) {
      return errResult("INVALID_PROJECT_KEY", "项目标识不能为空");
    }
    if (!params.proposedContent || params.proposedContent.trim().length === 0) {
      return errResult("EMPTY_GOAL_CONTENT", "提议的新目标正文不能为空");
    }
    const attr = resolveAttributionEnvelope({
      actorKind: params.actorKind ?? (params.proposedByKind === "human" ? "human" : "bot"),
      actorId: params.proposedById || "system",
      recordedBy: params.proposedByKind === "human" ? "panel:projects" : "tool:propose_goal_change",
      override: params.attribution,
    });
    const attrCheck = validateAttributionEnvelope(attr);
    if (!attrCheck.ok) {
      return errResult("INVALID_ATTRIBUTION", attrCheck.reason ?? "四格归属留痕校验失败");
    }
    try {
      const created = this.storage.runControlTx(() => {
        const prop = this.storage.createGoalProposal({
          projectKey: params.projectKey.trim(),
          title: params.title,
          proposedContent: params.proposedContent,
          rationale: params.rationale,
          sourceMessageId: params.sourceMessageId,
          proposedByKind: params.proposedByKind ?? (attr.actorKind === "human" ? "human" : "bot"),
          proposedById: attr.actorId,
        });
        if (!prop) return null;
        const traceId = nextId("trace");
        const evt = this.storage.appendEvent({
          type: "project.goal_proposed",
          actor: { kind: attr.actorKind, id: attr.actorId },
          subject: { kind: "goal_proposal", id: prop.proposalId },
          payload: {
            projectId: prop.projectId,
            baseVersion: prop.baseVersion,
            title: prop.title,
            rationale: prop.rationale,
          },
          refs: [
            { kind: "project", id: prop.projectId },
            { kind: "goal_proposal", id: prop.proposalId },
          ],
          traceId,
        });
        this.storage.appendAudit({
          actorKind: attr.actorKind,
          actorId: attr.actorId,
          action: "project.goal.propose",
          targetKind: "goal_proposal",
          targetId: prop.proposalId,
          decision: "allow",
          reason: `base_v${prop.baseVersion}`,
          traceId,
          eventId: evt.eventId,
          onBehalfOf: attr.onBehalfOf,
          recordedBy: attr.recordedBy,
          delegationRef: attr.delegationRef,
        });
        return prop;
      });
      if (!created) return errResult("PROJECT_NOT_FOUND", `未找到项目：${params.projectKey}`);
      return okResult(created, [{ kind: "refresh_panel", scope: "projects" }]);
    } catch (err) {
      return errResult("GOAL_PROPOSE_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /** Human Gate ONLY (ONLY exposed on `EngineForPanel`, NEVER on `EngineForTools`). */
  approveGoalProposal(params: {
    readonly proposalId: string;
    readonly actorId: string;
    readonly note?: string;
    readonly actorKind?: ActorKind;
    readonly humanApprovalVerified?: boolean;
    readonly attribution?: Partial<AttributionEnvelope>;
  }): DomainResult<{ readonly proposal: GoalProposalView; readonly appliedDoc: DocRecordView }> {
    if (!params.proposalId || params.proposalId.trim().length === 0) {
      return errResult("INVALID_PROPOSAL_ID", "草案标识不能为空");
    }
    const gate = this.assertHumanGate(params, {
      action: "project.goal.approve",
      targetKind: "goal_proposal",
      targetId: params.proposalId.trim(),
      denyMessage: "项目总目标变更属于不可代人门，必须由已通过身份校验的你本人在面板显式确认生效",
      delegationRef: "human_gate:project.goal.approve",
    });
    if (!gate.ok) return gate.result;
    const attr = gate.attr;
    try {
      const settled = runAuditedControlTx(
        this.storage,
        {
          attr,
          audit: (res) => ({
            action: "project.goal.approve",
            targetKind: "goal_proposal",
            targetId: res.proposal.proposalId,
            reason: `owner_approved_goal_v${res.appliedDoc.version}`,
          }),
          event: (res) => ({
            type: "project.goal_proposal_approved",
            subject: { kind: "goal_proposal", id: res.proposal.proposalId },
            payload: {
              projectId: res.proposal.projectId,
              appliedDocId: res.appliedDoc.docId,
              version: res.appliedDoc.version,
              path: res.appliedDoc.path,
              sha256: res.appliedDoc.sha256,
              note: res.proposal.decisionNote,
            },
            refs: [
              { kind: "project", id: res.proposal.projectId },
              { kind: "goal_proposal", id: res.proposal.proposalId },
              { kind: "doc", id: res.appliedDoc.docId },
            ],
          }),
        },
        () => {
          const res = this.storage.settleGoalProposal(params.proposalId.trim(), "approved", attr.actorId, params.note);
          if (!res || !res.appliedDoc) return null;
          return { proposal: res.proposal, appliedDoc: res.appliedDoc };
        },
      );
      if (!settled) return errResult("PROPOSAL_NOT_FOUND", `未找到目标变更草案：${params.proposalId}`);
      return okResult(settled, [{ kind: "refresh_panel", scope: "projects" }]);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.startsWith("PROPOSAL_NOT_PENDING:")) {
        return errResult("PROPOSAL_NOT_PENDING", msg.slice("PROPOSAL_NOT_PENDING:".length).trim());
      }
      if (msg.startsWith("GOAL_PROPOSAL_STALE:")) {
        return errResult("GOAL_PROPOSAL_STALE", msg.slice("GOAL_PROPOSAL_STALE:".length).trim());
      }
      return errResult("GOAL_APPROVE_FAILED", msg);
    }
  }

  /** Human Gate ONLY (ONLY exposed on `EngineForPanel`, NEVER on `EngineForTools`). */
  rejectGoalProposal(params: {
    readonly proposalId: string;
    readonly actorId: string;
    readonly note?: string;
    readonly actorKind?: ActorKind;
    readonly humanApprovalVerified?: boolean;
    readonly attribution?: Partial<AttributionEnvelope>;
  }): DomainResult<GoalProposalView> {
    if (!params.proposalId || params.proposalId.trim().length === 0) {
      return errResult("INVALID_PROPOSAL_ID", "草案标识不能为空");
    }
    const gate = this.assertHumanGate(params, {
      action: "project.goal.reject",
      targetKind: "goal_proposal",
      targetId: params.proposalId.trim(),
      denyMessage: "项目总目标变更裁决属于不可代人门，必须由已通过身份校验的你本人操作",
      delegationRef: "human_gate:project.goal.reject",
    });
    if (!gate.ok) return gate.result;
    const attr = gate.attr;
    try {
      const settled = runAuditedControlTx(
        this.storage,
        {
          attr,
          audit: (proposal) => ({
            action: "project.goal.reject",
            targetKind: "goal_proposal",
            targetId: proposal.proposalId,
            reason: proposal.decisionNote || "owner_rejected_goal_proposal",
          }),
          event: (proposal) => ({
            type: "project.goal_proposal_rejected",
            subject: { kind: "goal_proposal", id: proposal.proposalId },
            payload: {
              projectId: proposal.projectId,
              note: proposal.decisionNote,
            },
            refs: [
              { kind: "project", id: proposal.projectId },
              { kind: "goal_proposal", id: proposal.proposalId },
            ],
          }),
        },
        () => {
          const res = this.storage.settleGoalProposal(params.proposalId.trim(), "rejected", attr.actorId, params.note);
          if (!res) return null;
          return res.proposal;
        },
      );
      if (!settled) return errResult("PROPOSAL_NOT_FOUND", `未找到目标变更草案：${params.proposalId}`);
      return okResult(settled, [{ kind: "refresh_panel", scope: "projects" }]);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.startsWith("PROPOSAL_NOT_PENDING:")) {
        return errResult("PROPOSAL_NOT_PENDING", msg.slice("PROPOSAL_NOT_PENDING:".length).trim());
      }
      return errResult("GOAL_REJECT_FAILED", msg);
    }
  }

  // ── M2: BOT x Function Binary Ontology, Single-Writer, Skills & Delegation ─

  listBots(): DomainResult<readonly BotDetailView[]> {
    try {
      const key = this.cacheGenerationScope("control");
      const cached = this.botsCache.get(key);
      if (cached) return okResult(cached);
      return okResult(this.botsCache.set(key, this.storage.listBots()));
    } catch (err) {
      return errResult("BOT_LIST_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  getBotDetail(botId: string): DomainResult<BotDetailView> {
    try {
      const bot = this.storage.getBotDetail(botId);
      if (!bot) return errResult("BOT_NOT_FOUND", `BOT not found: ${botId}`);
      return okResult(bot);
    } catch (err) {
      return errResult("BOT_GET_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  createBot(
    input: Parameters<StoragePort["createBot"]>[0],
    actorId: string,
    options?: CallAttributionOptions,
  ): DomainResult<BotDetailView> {
    if (!input.name || input.name.trim().length === 0) {
      return errResult("INVALID_BOT_NAME", "BOT name is required");
    }
    if (input.kind !== undefined && !isBotKind(input.kind)) {
      return errResult("INVALID_BOT_KIND", "BOT kind must be one of agent/tool_carrier");
    }
    const attr = resolveAttributionEnvelope({
      actorKind: options?.actorKind ?? "human",
      actorId,
      recordedBy: "panel:bots",
      override: options?.attribution,
    });
    try {
      const created = this.storage.runControlTx(() => {
        const bot = this.storage.createBot(input, attr.actorId);
        const traceId = nextId("trace");
        const evt = this.storage.appendEvent({
          type: "bot.created",
          actor: { kind: attr.actorKind, id: attr.actorId },
          subject: { kind: "bot", id: bot.botId },
          payload: { name: bot.name, kind: bot.kind, scopeKind: bot.scopeKind, scopeId: bot.scopeId },
          refs: [{ kind: "bot", id: bot.botId }],
          traceId,
        });
        this.storage.appendAudit({
          actorKind: attr.actorKind,
          actorId: attr.actorId,
          action: "bot.create",
          targetKind: "bot",
          targetId: bot.botId,
          decision: "allow",
          reason: "owner_action",
          traceId,
          eventId: evt.eventId,
          onBehalfOf: attr.onBehalfOf,
          recordedBy: attr.recordedBy,
          delegationRef: attr.delegationRef,
        });
        return bot;
      });
      return okResult(created, [{ kind: "refresh_panel", scope: "bots" }]);
    } catch (err) {
      return errResult("BOT_CREATE_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * v3.1 owner-only BOT rename. Validates trim/empty/control chars/≤80 UTF-8 bytes and same-scope
   * uniqueness; updates `sf_bots.name` only (active_version + avoid frozen untouched).
   * Emits `bot.renamed` + four-cell audit `bot.rename`. Temporal session-title linkage is
   * orchestrated by `SteeringDispatcher.renameBot` (host rename + sf_sessions.title via renameSession).
   */
  renameBot(
    botId: string,
    rawName: string,
    actorId: string,
    options?: CallAttributionOptions,
  ): DomainResult<BotRenameOutcome> {
    if (!botId || botId.trim().length === 0) return errResult("INVALID_BOT_ID", "BOT 标识不能为空");
    const nameCheck = normalizeBotName(rawName);
    if (!nameCheck.ok) return errResult(nameCheck.code, nameCheck.message);
    const cleanName = nameCheck.name;
    const attr = resolveAttributionEnvelope({
      actorKind: options?.actorKind ?? "human",
      actorId,
      recordedBy: "panel:bots",
      override: options?.attribution,
    });
    const attrCheck = validateAttributionEnvelope(attr);
    if (!attrCheck.ok) return errResult("INVALID_ATTRIBUTION", attrCheck.reason ?? "四格归属留痕校验失败");
    try {
      const existing = this.storage.getBotDetail(botId.trim());
      if (!existing) return errResult("BOT_NOT_FOUND", `BOT not found: ${botId}`);
      if (existing.name === cleanName) {
        return okResult({ bot: existing, previousName: existing.name, changed: false }, []);
      }
      // Same-scope uniqueness pre-check for a friendly 409 before SQLite's UNIQUE constraint fires.
      const siblings = this.storage.listBots().filter(
        (b) =>
          b.botId !== existing.botId
          && b.name === cleanName
          && b.scopeKind === existing.scopeKind
          && b.scopeId === existing.scopeId,
      );
      if (siblings.length > 0) {
        return errResult(
          "BOT_NAME_CONFLICT",
          `同一作用域内已存在同名 BOT「${cleanName}」（名称必须唯一，请换一个名称）`,
        );
      }
      const renamed = this.storage.runControlTx(() => {
        const bot = this.storage.renameBot(existing.botId, cleanName);
        if (!bot) return null;
        const traceId = nextId("trace");
        const evt = this.storage.appendEvent({
          type: "bot.renamed",
          actor: { kind: attr.actorKind, id: attr.actorId },
          subject: { kind: "bot", id: bot.botId },
          payload: {
            botId: bot.botId,
            previousName: existing.name,
            name: bot.name,
            scopeKind: bot.scopeKind,
            scopeId: bot.scopeId,
            activeVersion: bot.activeVersion,
          },
          refs: [{ kind: "bot", id: bot.botId }],
          traceId,
        });
        this.storage.appendAudit({
          actorKind: attr.actorKind,
          actorId: attr.actorId,
          action: "bot.rename",
          targetKind: "bot",
          targetId: bot.botId,
          decision: "allow",
          reason: `${existing.name} -> ${bot.name}`,
          traceId,
          eventId: evt.eventId,
          onBehalfOf: attr.onBehalfOf,
          recordedBy: attr.recordedBy,
          delegationRef: attr.delegationRef,
        });
        return bot;
      });
      if (!renamed) return errResult("BOT_NOT_FOUND", `BOT not found: ${botId}`);
      return okResult(
        { bot: renamed, previousName: existing.name, changed: true },
        [{ kind: "refresh_panel", scope: "bots" }, { kind: "refresh_panel", scope: "projects" }],
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.startsWith("BOT_NAME_CONFLICT:") || /UNIQUE constraint failed: sf_bots/i.test(msg)) {
        return errResult("BOT_NAME_CONFLICT", msg.startsWith("BOT_NAME_CONFLICT:") ? msg.slice("BOT_NAME_CONFLICT:".length).trim() : "同一作用域内已存在同名 BOT");
      }
      if (msg.startsWith("BOT_NOT_FOUND:")) return errResult("BOT_NOT_FOUND", msg.slice("BOT_NOT_FOUND:".length).trim());
      return errResult("BOT_RENAME_FAILED", msg);
    }
  }

  updateBotVersion(
    botId: string,
    input: Parameters<StoragePort["updateBotVersion"]>[1],
    actorId: string,
    options?: CallAttributionOptions,
  ): DomainResult<BotDetailView> {
    const attr = resolveAttributionEnvelope({
      actorKind: options?.actorKind ?? "human",
      actorId,
      recordedBy: "panel:bots",
      override: options?.attribution,
    });
    try {
      const current = this.storage.getBotDetail(botId);
      if (!current) return errResult("BOT_NOT_FOUND", `BOT not found: ${botId}`);
      if (
        current.avoidFrozen
        && input.avoidText !== undefined
        && input.avoidText !== (current.currentVersion?.avoidText ?? "")
      ) {
        return errResult(
          "BOT_AVOID_FROZEN",
          "该 BOT 的红线（avoid）已不可逆冻结，禁止修改或清空",
        );
      }
      const updated = this.storage.runControlTx(() => {
        const bot = this.storage.updateBotVersion(botId, input, attr.actorId);
        if (!bot) return null;
        this.storage.appendEvent({
          type: "bot.version_updated",
          actor: { kind: attr.actorKind, id: attr.actorId },
          subject: { kind: "bot", id: botId },
          payload: { version: bot.activeVersion },
          refs: [{ kind: "bot", id: botId }],
          traceId: nextId("trace"),
        });
        return bot;
      });
      if (!updated) return errResult("BOT_NOT_FOUND", `BOT not found: ${botId}`);
      return okResult(updated, [{ kind: "refresh_panel", scope: "bots" }]);
    } catch (err) {
      return errResult("BOT_UPDATE_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /** Human Gate ONLY (NOT exposed on `EngineForTools`). Irreversible! */
  freezeAvoid(
    botId: string,
    actorId: string,
    options?: CallAttributionOptions,
  ): DomainResult<BotDetailView> {
    const attr = resolveAttributionEnvelope({
      actorKind: options?.actorKind ?? "human",
      actorId,
      recordedBy: "panel:human_gate",
      delegationRef: "human_gate:bot.avoid.freeze",
      override: options?.attribution,
    });
    const attrCheck = validateAttributionEnvelope(attr);
    if (!attrCheck.ok) return errResult("POLICY_DENIED", attrCheck.reason ?? "四格归属留痕校验失败");
    try {
      const existing = this.storage.getBotDetail(botId);
      if (!existing) return errResult("BOT_NOT_FOUND", `BOT not found: ${botId}`);
      const avoidText = existing.currentVersion?.avoidText?.trim() ?? "";
      if (avoidText.length === 0) {
        return errResult("EMPTY_AVOID_TEXT", "该 BOT 红线（avoid）为空，禁止冻结空白红线");
      }
      const policyRes = this.evaluatePolicy({
        actorKind: attr.actorKind,
        actorId: attr.actorId,
        capability: "bot.avoid.freeze",
        scopeKind: "global",
        scopeId: botId,
        humanApprovalVerified: options?.humanApprovalVerified ?? (attr.actorKind === "human"),
        auditAction: "bot.avoid.freeze",
        auditTargetKind: "bot",
        auditTargetId: botId,
        attribution: attr,
      });
      if (!policyRes.ok || !policyRes.data.allowed) {
        return errResult("POLICY_DENIED", policyRes.ok ? policyRes.data.reason : policyRes.message);
      }
      const updated = runAuditedControlTx(
        this.storage,
        {
          attr,
          audit: () => ({
            action: "bot.freeze_avoid",
            targetKind: "bot",
            targetId: botId,
            reason: "irreversible_human_gate",
          }),
          event: (bot) => ({
            type: "bot.avoid_frozen",
            subject: { kind: "bot", id: botId },
            payload: { botId, activeVersion: bot.activeVersion, irreversible: true },
            refs: [{ kind: "bot", id: botId }],
          }),
        },
        () => this.storage.freezeBotAvoid(botId, attr.actorId),
      );
      if (!updated) return errResult("BOT_NOT_FOUND", `BOT not found: ${botId}`);
      return okResult(updated, [{ kind: "refresh_panel", scope: "bots" }]);
    } catch (err) {
      return errResult("BOT_FREEZE_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /** Human Gate ONLY (NOT exposed on `EngineForTools`). */
  setFlagshipBot(
    botId: string,
    actorId: string,
    options?: CallAttributionOptions,
  ): DomainResult<BotDetailView> {
    const attr = resolveAttributionEnvelope({
      actorKind: options?.actorKind ?? "human",
      actorId,
      recordedBy: "panel:bots",
      override: options?.attribution,
    });
    try {
      const target = this.storage.getBotDetail(botId);
      if (target && isToolCarrier(target)) {
        return errResult("TOOL_CARRIER_FLAGSHIP_FORBIDDEN", `工具载体 BOT「${target.name}」不能成为旗舰 BOT`);
      }
      const updated = this.storage.runControlTx(() => {
        const bot = this.storage.setFlagshipBot(botId);
        if (!bot) return null;
        const traceId = nextId("trace");
        this.storage.appendEvent({
          type: "bot.flagship_set",
          actor: { kind: attr.actorKind, id: attr.actorId },
          subject: { kind: "bot", id: botId },
          payload: { botId, name: bot.name },
          refs: [{ kind: "bot", id: botId }],
          traceId,
        });
        return bot;
      });
      if (!updated) return errResult("BOT_NOT_FOUND", `Active BOT not found: ${botId}`);
      return okResult(updated, [{ kind: "refresh_panel", scope: "bots" }]);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.startsWith("TOOL_CARRIER_FLAGSHIP_FORBIDDEN:")) {
        return errResult("TOOL_CARRIER_FLAGSHIP_FORBIDDEN", msg.slice("TOOL_CARRIER_FLAGSHIP_FORBIDDEN:".length).trim());
      }
      return errResult("BOT_FLAGSHIP_FAILED", msg);
    }
  }

  acquireBotWriter(botId: string, sessionUid: string, ttlMs?: number): DomainResult<BotWriterView> {
    try {
      const res = this.storage.acquireBotWriter(botId, sessionUid, ttlMs);
      if (!res.ok) return errResult(res.code, res.message);
      return okResult(res.writer, [{ kind: "refresh_panel", scope: "bots" }]);
    } catch (err) {
      return errResult("BOT_WRITER_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /** Program-Exclusive / Owner Gate (NOT exposed on `EngineForTools`). */
  transferWriter(
    botId: string,
    fromSessionUid: string,
    toSessionUid: string,
    reason: string,
    actorId: string,
    options?: CallAttributionOptions,
  ): DomainResult<BotWriterView> {
    const attr = resolveAttributionEnvelope({
      actorKind: options?.actorKind ?? "human",
      actorId,
      recordedBy: "panel:bots",
      override: options?.attribution,
    });
    try {
      const failure: { current: { readonly code: string; readonly message: string } | null } = { current: null };
      const writer = runAuditedControlTx(
        this.storage,
        {
          attr,
          audit: () => ({
            action: "bot.writer.transfer",
            targetKind: "bot",
            targetId: botId,
            reason: reason || "explicit_transfer",
          }),
          event: () => ({
            type: "bot.writer_transferred",
            subject: { kind: "bot", id: botId },
            payload: { fromSessionUid, toSessionUid, reason },
            refs: [{ kind: "bot", id: botId }, { kind: "session", id: toSessionUid }],
          }),
        },
        () => {
          const transferred = this.storage.transferBotWriter(botId, fromSessionUid, toSessionUid, reason);
          if (!transferred.ok) {
            failure.current = { code: transferred.code, message: transferred.message };
            return null;
          }
          return transferred.writer;
        },
      );
      if (!writer) return errResult(failure.current!.code, failure.current!.message);
      return okResult(writer, [{ kind: "refresh_panel", scope: "bots" }]);
    } catch (err) {
      return errResult("BOT_WRITER_TRANSFER_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /** Program-Exclusive / Owner Gate (NOT exposed on `EngineForTools`). */
  takeoverWriter(
    botId: string,
    toSessionUid: string,
    reason: string,
    actorId: string,
    force: boolean = false,
    options?: CallAttributionOptions,
  ): DomainResult<BotWriterView> {
    const attr = resolveAttributionEnvelope({
      actorKind: options?.actorKind ?? "human",
      actorId,
      recordedBy: "panel:human_gate",
      delegationRef: "human_gate:bot.writer.takeover",
      override: options?.attribution,
    });
    const attrCheck = validateAttributionEnvelope(attr);
    if (!attrCheck.ok) return errResult("POLICY_DENIED", attrCheck.reason ?? "四格归属留痕校验失败");
    try {
      const policyRes = this.evaluatePolicy({
        actorKind: attr.actorKind,
        actorId: attr.actorId,
        capability: "bot.writer.takeover",
        scopeKind: "global",
        scopeId: botId,
        humanApprovalVerified: options?.humanApprovalVerified ?? (attr.actorKind === "human"),
        reason,
        auditAction: "bot.writer.takeover",
        auditTargetKind: "bot",
        auditTargetId: botId,
        attribution: attr,
      });
      if (!policyRes.ok || !policyRes.data.allowed) {
        return errResult("POLICY_DENIED", policyRes.ok ? policyRes.data.reason : policyRes.message);
      }
      const failure: { current: { readonly code: string; readonly message: string } | null } = { current: null };
      const writer = runAuditedControlTx(
        this.storage,
        {
          attr,
          audit: () => ({
            action: "bot.writer.takeover",
            targetKind: "bot",
            targetId: botId,
            reason: reason || (force ? "forced_human_takeover" : "expired_takeover"),
          }),
          event: () => ({
            type: "bot.writer_taken_over",
            subject: { kind: "bot", id: botId },
            payload: { toSessionUid, reason, force },
            refs: [{ kind: "bot", id: botId }, { kind: "session", id: toSessionUid }],
          }),
        },
        () => {
          const taken = this.storage.takeoverBotWriter(botId, toSessionUid, reason, force);
          if (!taken.ok) {
            failure.current = { code: taken.code, message: taken.message };
            return null;
          }
          return taken.writer;
        },
      );
      if (!writer) return errResult(failure.current!.code, failure.current!.message);
      return okResult(writer, [{ kind: "refresh_panel", scope: "bots" }]);
    } catch (err) {
      return errResult("BOT_WRITER_TAKEOVER_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * Owner Gate: release the active single-writer lease without handing it to
   * another session. The predecessor session is recorded truthfully; no fake
   * session identity and no successor lease is ever inserted.
   */
  releaseWriter(
    botId: string,
    fromSessionUid: string,
    reason: string,
    actorId: string,
    options?: CallAttributionOptions,
  ): DomainResult<BotWriterView> {
    const attr = resolveAttributionEnvelope({
      actorKind: options?.actorKind ?? "human",
      actorId,
      recordedBy: "panel:bots",
      override: options?.attribution,
    });
    const attrCheck = validateAttributionEnvelope(attr);
    if (!attrCheck.ok) return errResult("POLICY_DENIED", attrCheck.reason ?? "四格归属留痕校验失败");
    const releaseReason = reason.trim() || "owner_panel_release";
    try {
      const failure: { current: { readonly code: string; readonly message: string } | null } = { current: null };
      const writer = runAuditedControlTx(
        this.storage,
        {
          attr,
          audit: () => ({
            action: "bot.writer.release",
            targetKind: "bot",
            targetId: botId,
            reason: releaseReason,
          }),
          event: (released) => ({
            type: "bot.writer_released",
            subject: { kind: "bot", id: botId },
            payload: { fromSessionUid, reason: releaseReason, releasedAt: released.releasedAt },
            refs: [{ kind: "bot", id: botId }, { kind: "session", id: fromSessionUid }],
          }),
        },
        () => {
          const released = this.storage.releaseBotWriter(botId, fromSessionUid, releaseReason);
          if (!released.ok) {
            failure.current = { code: released.code, message: released.message };
            return null;
          }
          return released.writer;
        },
      );
      if (!writer) return errResult(failure.current!.code, failure.current!.message);
      return okResult(writer, [{ kind: "refresh_panel", scope: "bots" }]);
    } catch (err) {
      return errResult("BOT_WRITER_RELEASE_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  mountBotFunction(
    botId: string,
    functionId: string,
    note: string,
    actorId: string,
    options?: CallAttributionOptions,
  ): DomainResult<{ readonly botId: string; readonly functionId: string }> {
    const attr = resolveAttributionEnvelope({
      actorKind: options?.actorKind ?? "human",
      actorId,
      recordedBy: "panel:bots",
      override: options?.attribution,
    });
    try {
      const ok = this.storage.runControlTx(() => {
        const mounted = this.storage.mountBotFunction(botId, functionId, note, attr.actorId);
        if (!mounted) return false;
        this.storage.appendEvent({
          type: "bot.function_mounted",
          actor: { kind: attr.actorKind, id: attr.actorId },
          subject: { kind: "bot", id: botId },
          payload: { botId, functionId, note },
          refs: [{ kind: "bot", id: botId }, { kind: "function", id: functionId }],
          traceId: nextId("trace"),
        });
        return true;
      });
      if (!ok) return errResult("MOUNT_FAILED", "BOT or Function not found");
      return okResult(
        { botId, functionId },
        [
          { kind: "invalidate_skills", reason: `mounted:${botId}:${functionId}` },
          { kind: "refresh_panel", scope: "bots" },
        ],
      );
    } catch (err) {
      // [local-wiring-do-not-merge] propagate coded storage failures (FUNCTION_NOT_PUBLISHED).
      return errResult(errorCodeOf(err) ?? "MOUNT_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  unmountBotFunction(
    botId: string,
    functionId: string,
    actorId: string,
    options?: CallAttributionOptions,
  ): DomainResult<{ readonly botId: string; readonly functionId: string; readonly signalId: string | null }> {
    const attr = resolveAttributionEnvelope({
      actorKind: options?.actorKind ?? "human",
      actorId,
      recordedBy: "panel:bots",
      override: options?.attribution,
    });
    try {
      const ok = this.storage.runControlTx(() => {
        const unmounted = this.storage.unmountBotFunction(botId, functionId, attr.actorId);
        if (!unmounted) return false;
        this.storage.appendEvent({
          type: "bot.function_unmounted",
          actor: { kind: attr.actorKind, id: attr.actorId },
          subject: { kind: "bot", id: botId },
          payload: { botId, functionId },
          refs: [{ kind: "bot", id: botId }, { kind: "function", id: functionId }],
          traceId: nextId("trace"),
        });
        return true;
      });
      if (!ok) return errResult("UNMOUNT_FAILED", "Active mount not found");
      return okResult(
        { botId, functionId, signalId: null },
        [
          { kind: "invalidate_skills", reason: `unmounted:${botId}:${functionId}` },
          { kind: "refresh_panel", scope: "bots" },
        ],
      );
    } catch (err) {
      return errResult("UNMOUNT_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  listFunctions(filter?: { readonly status?: FunctionStatus }): DomainResult<readonly FunctionBriefView[]> {
    try {
      const cacheKey = engineCacheKey(this.cacheGenerationScope("control"), filter?.status ?? "");
      const cached = this.functionsCache.get(cacheKey);
      if (cached) return okResult(cached);
      return okResult(this.functionsCache.set(cacheKey, this.storage.listFunctions(filter)));
    } catch (err) {
      return errResult("FUNCTION_LIST_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  getFunctionDetail(functionIdOrSlug: string): DomainResult<FunctionDetailView> {
    try {
      const fn = this.storage.getFunctionDetail(functionIdOrSlug);
      if (!fn) return errResult("FUNCTION_NOT_FOUND", `Function not found: ${functionIdOrSlug}`);
      return okResult(fn);
    } catch (err) {
      return errResult("FUNCTION_GET_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  listPublishedFunctionsForSkills(): DomainResult<readonly FunctionDetailView[]> {
    try {
      return okResult(this.storage.listPublishedFunctionsDetailed());
    } catch (err) {
      return errResult("FUNCTION_LIST_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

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
    options?: CallAttributionOptions,
  ): DomainResult<FunctionDetailView> {
    if (!input.name || input.name.trim().length === 0) {
      return errResult("INVALID_FUNCTION_NAME", "Function name is required");
    }
    if (!input.summary || input.summary.trim().length === 0) {
      return errResult("INVALID_FUNCTION_SUMMARY", "Function summary is required");
    }
    const attr = resolveAttributionEnvelope({
      actorKind: options?.actorKind ?? "human",
      actorId,
      recordedBy: "panel:functions",
      delegationRef: input.status === "published" ? "human_gate:function.publish" : null,
      override: options?.attribution,
    });
    const attrCheck = validateAttributionEnvelope(attr);
    if (!attrCheck.ok) return errResult("POLICY_DENIED", attrCheck.reason ?? "四格归属留痕校验失败");
    try {
      const humanVerified = options?.humanApprovalVerified ?? (attr.actorKind === "human");
      if (input.status === "published") {
        const pubCheck = this.evaluatePolicy({
          actorKind: attr.actorKind,
          actorId: attr.actorId,
          capability: "function.publish",
          scopeKind: "global",
          scopeId: input.slug,
          humanApprovalVerified: humanVerified,
          auditAction: "function.publish",
          auditTargetKind: "function",
          auditTargetId: input.slug,
          attribution: attr,
        });
        if (!pubCheck.ok || !pubCheck.data.allowed) {
          return errResult("POLICY_DENIED", pubCheck.ok ? pubCheck.data.reason : pubCheck.message);
        }
      }
      if (input.level !== undefined || (input.steps && input.steps.some((s) => s.acceptance.trim().length > 0))) {
        const critCheck = this.evaluatePolicy({
          actorKind: attr.actorKind,
          actorId: attr.actorId,
          capability: "function.criteria.approve",
          scopeKind: "global",
          scopeId: input.slug,
          humanApprovalVerified: humanVerified,
          auditAction: "function.criteria.approve",
          auditTargetKind: "function",
          auditTargetId: input.slug,
          attribution: attr,
        });
        if (!critCheck.ok || !critCheck.data.allowed) {
          return errResult("POLICY_DENIED", critCheck.ok ? critCheck.data.reason : critCheck.message);
        }
      }

      const created = runAuditedControlTx(
        this.storage,
        {
          attr,
          audit: (fn) => ({
            action: fn.status === "published" ? "function.create_and_publish" : "function.create",
            targetKind: "function",
            targetId: fn.functionId,
            reason: `slug=${fn.slug},level=${fn.level},status=${fn.status}`,
          }),
          event: (fn) => ({
            type: "function.created",
            subject: { kind: "function", id: fn.functionId },
            payload: { slug: fn.slug, name: fn.name, level: fn.level, status: fn.status },
            refs: [{ kind: "function", id: fn.functionId }],
          }),
        },
        () => this.storage.createFunction(input, attr.actorId),
      );
      return okResult(created, [
        ...(created.status === "published"
          ? [{ kind: "invalidate_skills" as const, reason: `created:${created.slug}` }]
          : []),
        { kind: "refresh_panel", scope: "bots" },
      ]);
    } catch (err) {
      return errResult(errorCodeOf(err) ?? "FUNCTION_CREATE_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  importFunctionPackage(
    rawText: string,
    actorId: string,
    publishImmediately: boolean = false,
    options?: CallAttributionOptions,
  ): DomainResult<FunctionDetailView> {
    const parsed = parseFunctionPackage(rawText);
    if (!parsed.ok) return errResult("INVALID_FUNCTION_PACKAGE", parsed.message);
    const attr = resolveAttributionEnvelope({
      actorKind: options?.actorKind ?? "human",
      actorId,
      recordedBy: "panel:functions_import",
      delegationRef: publishImmediately ? "human_gate:function.publish" : null,
      override: options?.attribution,
    });
    const attrCheck = validateAttributionEnvelope(attr);
    if (!attrCheck.ok) return errResult("POLICY_DENIED", attrCheck.reason ?? "四格归属留痕校验失败");
    try {
      const humanVerified = options?.humanApprovalVerified ?? (attr.actorKind === "human");
      if (publishImmediately) {
        const pubCheck = this.evaluatePolicy({
          actorKind: attr.actorKind,
          actorId: attr.actorId,
          capability: "function.publish",
          scopeKind: "global",
          scopeId: parsed.pkg.slug,
          humanApprovalVerified: humanVerified,
          auditAction: "function.publish",
          auditTargetKind: "function",
          auditTargetId: parsed.pkg.slug,
          attribution: attr,
        });
        if (!pubCheck.ok || !pubCheck.data.allowed) {
          return errResult("POLICY_DENIED", pubCheck.ok ? pubCheck.data.reason : pubCheck.message);
        }
      }
      if (parsed.pkg.steps.length > 0 || parsed.pkg.level) {
        const critCheck = this.evaluatePolicy({
          actorKind: attr.actorKind,
          actorId: attr.actorId,
          capability: "function.criteria.approve",
          scopeKind: "global",
          scopeId: parsed.pkg.slug,
          humanApprovalVerified: humanVerified,
          auditAction: "function.criteria.approve",
          auditTargetKind: "function",
          auditTargetId: parsed.pkg.slug,
          attribution: attr,
        });
        if (!critCheck.ok || !critCheck.data.allowed) {
          return errResult("POLICY_DENIED", critCheck.ok ? critCheck.data.reason : critCheck.message);
        }
      }

      const fn = runAuditedControlTx(
        this.storage,
        {
          attr,
          audit: (imported) => ({
            action: publishImmediately ? "function.import_and_publish" : "function.import",
            targetKind: "function",
            targetId: imported.functionId,
            reason: `slug=${imported.slug},rev=${imported.revision},status=${imported.status}`,
          }),
          event: (imported) => ({
            type: "function.imported",
            subject: { kind: "function", id: imported.functionId },
            payload: { slug: imported.slug, revision: imported.revision, status: imported.status, stepCount: imported.steps.length },
            refs: [{ kind: "function", id: imported.functionId }],
          }),
        },
        () => this.storage.importFunctionPackage(parsed.pkg, attr.actorId, publishImmediately),
      );
      return okResult(fn, [
        { kind: "invalidate_skills", reason: `imported:${fn.slug}` },
        { kind: "refresh_panel", scope: "bots" },
      ]);
    } catch (err) {
      return errResult(errorCodeOf(err) ?? "FUNCTION_IMPORT_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  exportFunctionPackage(functionIdOrSlug: string): DomainResult<{
    readonly markdown: string;
    readonly json: FunctionPackage;
  }> {
    try {
      const fn = this.storage.getFunctionDetail(functionIdOrSlug);
      if (!fn) return errResult("FUNCTION_NOT_FOUND", `Function not found: ${functionIdOrSlug}`);
      return okResult(serializeFunctionPackage(fn));
    } catch (err) {
      return errResult("FUNCTION_EXPORT_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  setFunctionStatus(
    functionId: string,
    status: FunctionStatus,
    actorId: string,
    reason?: string,
    options?: SetFunctionStatusOptions,
  ): DomainResult<FunctionDetailView> {
    const attr = resolveAttributionEnvelope({
      actorKind: options?.actorKind ?? "human",
      actorId,
      recordedBy: "panel:functions",
      delegationRef: status === "published" ? "human_gate:function.publish" : null,
      override: options?.attribution,
    });
    const attrCheck = validateAttributionEnvelope(attr);
    if (!attrCheck.ok) return errResult("POLICY_DENIED", attrCheck.reason ?? "四格归属留痕校验失败");
    try {
      const beforeDetail = this.storage.getFunctionDetail(functionId);
      // R2 — a blocked Function may not be downgraded to draft/review to dodge the unfreeze gate,
      // and deprecated/retired Functions may not be re-activated on their old revision. Only a
      // higher repair revision published through the four gates (or rollbackFunctionRevision) works.
      if (beforeDetail && beforeDetail.status === "blocked" && (status === "draft" || status === "review")) {
        return errResult(
          "BLOCKED_FROZEN_UNTIL_UNBLOCK",
          `职能「${beforeDetail.name}」当前处于熔断状态（blocked），不得降级为 ${status} 绕过解冻；必须由你本人绑定并发布更高修复修订（补齐 prediction、active 案例与实测样本后走统一解冻发布）`,
        );
      }
      if (beforeDetail && (beforeDetail.status === "deprecated" || beforeDetail.status === "retired") && status === "published") {
        return errResult(
          "FUNCTION_REACTIVATION_REQUIRES_NEW_REVISION",
          `职能「${beforeDetail.name}」当前为 ${beforeDetail.status}，不可直接把旧修订重新启用；请使用 rollbackFunctionRevision 回到曾发布版本，或新建并发布新的修订`,
        );
      }
      if (status === "published") {
        const pubCheck = this.evaluatePolicy({
          actorKind: attr.actorKind,
          actorId: attr.actorId,
          capability: "function.publish",
          scopeKind: "global",
          scopeId: functionId,
          humanApprovalVerified: options?.humanApprovalVerified ?? (attr.actorKind === "human"),
          reason,
          auditAction: "function.publish",
          auditTargetKind: "function",
          auditTargetId: functionId,
          attribution: attr,
        });
        if (!pubCheck.ok || !pubCheck.data.allowed) {
          return errResult("POLICY_DENIED", pubCheck.ok ? pubCheck.data.reason : pubCheck.message);
        }
      }

      // ── v2.7 C2 (#4) Human Gate #4: degradation-guard unfreeze ─────────────
      // `recordFunctionOutcome` trips the circuit breaker after 3 consecutive failures and writes
      // `status = 'blocked'`. Before v2.7 any write path could flip that straight back with zero
      // evidence, so "被熔断" was purely cosmetic. Lifting the breaker now requires (a) a verified
      // human owner and (b) a revision strictly newer than the live one — i.e. real repair evidence
      // instead of a single click. Identity comes from `actorKind`, never from a `"human:"` prefix.
      let unblockRevisionId: string | null = null;
      // blocked -> deprecated/retired is allowed (not a return to service); skip the unfreeze path.
      // blocked -> published goes through the human+higher-revision unblock branch; draft/review were
      // already rejected above with BLOCKED_FROZEN_UNTIL_UNBLOCK.
      const before = beforeDetail;
      if (status !== "blocked" && status !== "deprecated" && status !== "retired") {
        if (before && before.status === "blocked") {
          const unblockGate = this.assertHumanGate(
            {
              actorId: attr.actorId,
              actorKind: attr.actorKind,
              humanApprovalVerified: attr.actorKind === "human",
              attribution: attr,
            },
            {
              action: "function.unblock",
              targetKind: "function",
              targetId: functionId,
              denyCode: "HUMAN_GATE_REQUIRED",
              denyMessage:
                `职能「${before.name}」当前处于熔断状态（blocked），解冻必须由你本人签字确认；非人类主体（actorKind=${attr.actorKind}）无权解除退化护栏`,
              denyReason: `HUMAN_GATE_REQUIRED: 退化护栏解冻仅限你本人（actorKind=${attr.actorKind}）`,
              recordedBy: attr.recordedBy,
              delegationRef: attr.delegationRef ?? undefined,
              legacyAttributionSlots: true,
              legacyKindOnly: true,
            },
          );
          if (!unblockGate.ok) return unblockGate.result;
          const liveRevision = before.currentRevisionId
            ? (before.revisions ?? []).find((r) => r.revisionId === before.currentRevisionId)
            : undefined;
          const liveRevisionNo = Number(liveRevision?.revision ?? before.revision ?? 0);
          const newerRevisions = (before.revisions ?? []).filter(
            (r) => Number(r.revision) > liveRevisionNo,
          );
          const explicitId =
            typeof options?.unblockRevisionId === "string" ? options.unblockRevisionId.trim() : "";
          const targetRevision = explicitId
            ? newerRevisions.find((r) => r.revisionId === explicitId)
            : [...newerRevisions].sort((a, b) => Number(b.revision) - Number(a.revision))[0];
          if (!targetRevision) {
            runAuditedControlTx(
              this.storage,
              {
                attr,
                audit: () => ({
                  action: "function.unblock",
                  targetKind: "function",
                  targetId: functionId,
                  decision: "deny",
                  reason: `UNBLOCK_REVISION_REQUIRED: 当前 v${liveRevisionNo} 无更高版本修订`,
                }),
              },
              () => true,
            );
            return errResult(
              "UNBLOCK_REVISION_REQUIRED",
              `职能「${before.name}」当前处于熔断状态（v${liveRevisionNo}），解冻前必须先创建一版高于 v${liveRevisionNo} 的修复修订并在解冻时绑定，不得未修复直接解冻`,
            );
          }
          unblockRevisionId = targetRevision.revisionId;
        }
      }

      const updated = runAuditedControlTx(
        this.storage,
        {
          attr,
          audit: (fn) => ({
            action: `function.status.${fn.status}`,
            targetKind: "function",
            targetId: functionId,
            reason: unblockRevisionId
              ? `${reason || "owner_status_change"} | unblock_revision=${unblockRevisionId}`
              : reason || "owner_status_change",
          }),
          event: (fn) => ({
            type: "function.status_changed",
            subject: { kind: "function", id: functionId },
            payload: {
              slug: fn.slug,
              status: fn.status,
              requestedStatus: status,
              reason: reason ?? "",
              ...(unblockRevisionId ? { unblockRevisionId } : {}),
            },
            refs: [{ kind: "function", id: functionId }],
          }),
        },
        () => {
          if (status === "published" && unblockRevisionId) {
            // v2.9 — unfreezing by binding a higher repair revision truly PUBLISHES that revision
            // through the unified gate (prediction + four gates); it never just flips a status bit.
            const published = this.storage.publishFunctionRevision(unblockRevisionId, attr.actorId, null);
            if (!published.ok) throw codedError(published.code, published.message);
            return published.detail;
          }
          return this.storage.setFunctionStatus(functionId, status, attr.actorId, reason);
        },
      );
      if (!updated) return errResult("FUNCTION_NOT_FOUND", `Function not found: ${functionId}`);
      return okResult(updated, [
        { kind: "invalidate_skills", reason: `status:${updated.slug}:${updated.status}` },
        { kind: "refresh_panel", scope: "bots" },
      ]);
    } catch (err) {
      return errResult(errorCodeOf(err) ?? "FUNCTION_STATUS_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  getFunctionRevision(revisionId: string): DomainResult<FunctionRevisionView> {
    if (!revisionId || revisionId.trim().length === 0) {
      return errResult("INVALID_REVISION_ID", "修订版本 ID 不能为空");
    }
    try {
      const rev = this.storage.getFunctionRevision(revisionId.trim());
      if (!rev) return errResult("REVISION_NOT_FOUND", `未找到职能修订版本：${revisionId}`);
      return okResult(rev);
    } catch (err) {
      return errResult("REVISION_GET_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * Creates a new `draft` revision on an existing function without touching live `current_revision_id`.
   * Safe for Worker & Panel drafting; cannot publish or mutate live skills.
   */
  createFunctionRevisionDraft(
    functionId: string,
    input: CreateFunctionRevisionDraftInput,
    actorId: string,
    options?: CallAttributionOptions,
  ): DomainResult<FunctionRevisionView> {
    if (!functionId || functionId.trim().length === 0) {
      return errResult("INVALID_FUNCTION_ID", "职能 ID 不能为空");
    }
    if (!input.body || input.body.trim().length === 0) {
      return errResult("EMPTY_REVISION_BODY", "职能修订正文不能为空");
    }
    const attr = resolveAttributionEnvelope({
      actorKind: options?.actorKind ?? "worker",
      actorId: actorId || "system",
      recordedBy: options?.actorKind === "human" ? "panel:functions" : "worker:function_draft",
      override: options?.attribution,
    });
    const attrCheck = validateAttributionEnvelope(attr);
    if (!attrCheck.ok) return errResult("INVALID_ATTRIBUTION", attrCheck.reason ?? "四格归属留痕校验失败");
    try {
      const created = this.storage.runControlTx(() => {
        const rev = this.storage.createFunctionRevisionDraft(functionId.trim(), input, attr.actorId);
        if (!rev) return null;
        this.storage.appendEvent({
          type: "function.revision_drafted",
          actor: { kind: attr.actorKind, id: attr.actorId },
          subject: { kind: "function_revision", id: rev.revisionId },
          payload: {
            functionId: rev.functionId,
            revision: rev.revision,
            proposalKind: input.proposalKind ?? "improve",
            memEntryId: rev.memEntryId,
          },
          refs: [
            { kind: "function", id: rev.functionId },
            { kind: "function_revision", id: rev.revisionId },
          ],
          traceId: nextId("trace"),
        });
        return rev;
      });
      if (!created) return errResult("FUNCTION_NOT_FOUND", `未找到职能：${functionId}`);
      return okResult(created, [{ kind: "refresh_panel", scope: "bots" }]);
    } catch (err) {
      return errResult("FUNCTION_REVISION_DRAFT_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /** Panel / Human Owner ONLY (NEVER exposed on `EngineForTools` or `EngineForWorker`). */
  updateFunctionRevisionDraft(
    revisionId: string,
    patch: UpdateFunctionRevisionDraftPatch,
    actorId: string,
    options?: CallAttributionOptions,
  ): DomainResult<FunctionRevisionView> {
    if (!revisionId || revisionId.trim().length === 0) {
      return errResult("INVALID_REVISION_ID", "修订版本 ID 不能为空");
    }
    const attr = resolveAttributionEnvelope({
      actorKind: options?.actorKind ?? "human",
      actorId: actorId || "owner",
      recordedBy: "panel:functions",
      override: options?.attribution,
    });
    const attrCheck = validateAttributionEnvelope(attr);
    if (!attrCheck.ok) return errResult("INVALID_ATTRIBUTION", attrCheck.reason ?? "四格归属留痕校验失败");
    try {
      const failure: { current: { readonly code: string; readonly message: string } | null } = { current: null };
      const rev = runAuditedControlTx(
        this.storage,
        {
          attr,
          audit: (updated) => ({
            action: "function.revision.edit",
            targetKind: "function_revision",
            targetId: updated.revisionId,
            reason: "human_draft_edit",
          }),
          event: (updated) => ({
            type: "function.revision_edited",
            subject: { kind: "function_revision", id: updated.revisionId },
            payload: {
              functionId: updated.functionId,
              revision: updated.revision,
              status: updated.status,
            },
            refs: [
              { kind: "function", id: updated.functionId },
              { kind: "function_revision", id: updated.revisionId },
            ],
          }),
        },
        () => {
          const updated = this.storage.updateFunctionRevisionDraft(revisionId.trim(), patch, attr.actorId);
          if (!updated.ok) {
            failure.current = { code: updated.code, message: updated.message };
            return null;
          }
          return updated.revision;
        },
      );
      if (!rev) return errResult(failure.current!.code, failure.current!.message);
      return okResult(rev, [{ kind: "refresh_panel", scope: "bots" }]);
    } catch (err) {
      return errResult("FUNCTION_REVISION_EDIT_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * Submits a `draft` revision for human review (`draft -> proposed`).
   * Enforces non-empty `predictionJson` inside storage. Safe for Worker & Panel; NEVER publishes.
   */
  submitFunctionRevisionProposal(
    revisionId: string,
    actorId: string,
    options?: CallAttributionOptions,
  ): DomainResult<FunctionRevisionView> {
    if (!revisionId || revisionId.trim().length === 0) {
      return errResult("INVALID_REVISION_ID", "修订版本 ID 不能为空");
    }
    const attr = resolveAttributionEnvelope({
      actorKind: options?.actorKind ?? "worker",
      actorId: actorId || "system",
      recordedBy: options?.actorKind === "human" ? "panel:functions" : "worker:function_propose",
      override: options?.attribution,
    });
    const attrCheck = validateAttributionEnvelope(attr);
    if (!attrCheck.ok) return errResult("INVALID_ATTRIBUTION", attrCheck.reason ?? "四格归属留痕校验失败");
    try {
      const res = this.storage.runControlTx(() => {
        const submitted = this.storage.submitFunctionRevisionProposal(revisionId.trim(), attr.actorId);
        if (!submitted.ok) return submitted;
        this.storage.appendEvent({
          type: "function.revision_proposed",
          actor: { kind: attr.actorKind, id: attr.actorId },
          subject: { kind: "function_revision", id: submitted.revision.revisionId },
          payload: {
            functionId: submitted.revision.functionId,
            revision: submitted.revision.revision,
          },
          refs: [
            { kind: "function", id: submitted.revision.functionId },
            { kind: "function_revision", id: submitted.revision.revisionId },
          ],
          traceId: nextId("trace"),
        });
        return submitted;
      });
      if (!res.ok) return errResult(res.code, res.message);
      return okResult(res.revision, [
        { kind: "refresh_panel", scope: "bots" },
        { kind: "refresh_panel", scope: "evolution" },
      ]);
    } catch (err) {
      return errResult("FUNCTION_REVISION_PROPOSE_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /** Human Gate ONLY (ONLY exposed on `EngineForPanel`, NEVER on `EngineForTools` or `EngineForWorker`). */
  publishFunctionRevision(
    revisionId: string,
    actorId: string,
    approvalId?: string | null,
    options?: CallAttributionOptions & { readonly publishIntent?: "normal" | "deprecate" },
  ): DomainResult<{ readonly detail: FunctionDetailView; readonly revision: FunctionRevisionView }> {
    if (!revisionId || revisionId.trim().length === 0) {
      return errResult("INVALID_REVISION_ID", "修订版本 ID 不能为空");
    }
    const gate = this.functionHumanGate(actorId, options, {
      action: "function.revision.publish",
      targetKind: "function_revision",
      targetId: revisionId.trim(),
      denyMessage: "职能发布属于不可代人门，必须由已通过身份校验的你本人在面板显式批准生效",
      denyReason: "职能发布生效属于不可代人门，禁止 AI 或非人类主体签发上线",
      delegationRef: approvalId ? `approval:${approvalId}` : "human_gate:function.publish",
    });
    if (!gate.ok) return gate.result;
    const attr = gate.attr;
    const humanVerified = options?.humanApprovalVerified ?? attr.actorKind === "human";
    // R1 — trusted publish intent ONLY from the explicit engine option (route reads explicit body
    // `publishIntent`). Never derived from editable revision context.
    const trustedProposalKind = options?.publishIntent === "deprecate" ? "deprecate" : "improve";

    try {
      const pubCheck = this.evaluatePolicy({
        actorKind: attr.actorKind,
        actorId: attr.actorId,
        capability: "function.publish",
        scopeKind: "global",
        scopeId: revisionId.trim(),
        humanApprovalVerified: humanVerified,
        auditAction: "function.revision.publish",
        auditTargetKind: "function_revision",
        auditTargetId: revisionId.trim(),
        attribution: attr,
      });
      if (!pubCheck.ok || !pubCheck.data.allowed) {
        return errResult("POLICY_DENIED", pubCheck.ok ? pubCheck.data.reason : pubCheck.message);
      }

      const res = runAuditedControlTx(
        this.storage,
        {
          attr,
          audit: (published) => ({
            action: "function.revision.publish",
            targetKind: "function_revision",
            targetId: published.revision.revisionId,
            reason: `owner_published_rev_${published.revision.revision}`,
          }),
          event: (published) => ({
            type: "function.revision_published",
            subject: { kind: "function", id: published.detail.functionId },
            payload: {
              slug: published.detail.slug,
              revisionId: published.revision.revisionId,
              revision: published.revision.revision,
              approvalId: approvalId ?? null,
            },
            refs: [
              { kind: "function", id: published.detail.functionId },
              { kind: "function_revision", id: published.revision.revisionId },
            ],
          }),
        },
        () => {
          const published = this.storage.publishFunctionRevision(revisionId.trim(), attr.actorId, approvalId ?? null, {
            trustedProposalKind,
          });
          if (!published.ok) throw codedError(published.code, published.message);
          return published;
        },
      );
      return okResult(
        { detail: res.detail, revision: res.revision },
        [
          { kind: "invalidate_skills", reason: `revision_published:${res.detail.slug}:v${res.revision.revision}` },
          { kind: "refresh_panel", scope: "bots" },
          { kind: "refresh_panel", scope: "evolution" },
        ],
      );
    } catch (err) {
      return errResult(errorCodeOf(err) ?? "FUNCTION_REVISION_PUBLISH_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * Human Gate ONLY (ONLY exposed on `EngineForPanel`, NEVER on `EngineForTools` or `EngineForWorker`).
   * Executes Decision A deep-copy merge: copies steps & cases into a new revision of target function
   * and marks all merged source functions `deprecated` (read-only archive).
   */
  mergeFunctions(
    input: MergeFunctionsInput,
    options?: CallAttributionOptions,
  ): DomainResult<MergeFunctionsResult> {
    const gate = this.functionHumanGate(input.actorId, options, {
      action: "function.merge",
      targetKind: "function",
      targetId: input.targetFunctionId,
      denyMessage: "职能合并属于不可代人门，必须由已通过身份校验的你本人在面板显式批准执行",
      denyReason: "职能合并与归档属于不可代人门，禁止 AI 或非人类主体直接执行",
      delegationRef: "human_gate:function.merge",
    });
    if (!gate.ok) return gate.result;
    const attr = gate.attr;
    const humanVerified = options?.humanApprovalVerified ?? attr.actorKind === "human";

    try {
      const pubCheck = this.evaluatePolicy({
        actorKind: attr.actorKind,
        actorId: attr.actorId,
        capability: "function.publish",
        scopeKind: "global",
        scopeId: input.targetFunctionId,
        humanApprovalVerified: humanVerified,
        auditAction: "function.merge",
        auditTargetKind: "function",
        auditTargetId: input.targetFunctionId,
        attribution: attr,
      });
      if (!pubCheck.ok || !pubCheck.data.allowed) {
        return errResult("POLICY_DENIED", pubCheck.ok ? pubCheck.data.reason : pubCheck.message);
      }

      const res = runAuditedControlTx(
        this.storage,
        {
          attr,
          audit: (merged) => ({
            action: "function.merge",
            targetKind: "function",
            targetId: merged.result.target.functionId,
            reason: `deep_copy_merged(${merged.result.deprecatedSourceIds.join(",")})`,
          }),
          event: (merged) => ({
            type: "function.merged",
            subject: { kind: "function", id: merged.result.target.functionId },
            payload: {
              targetFunctionId: merged.result.target.functionId,
              revisionId: merged.result.revision.revisionId,
              revision: merged.result.revision.revision,
              deprecatedSourceIds: merged.result.deprecatedSourceIds,
              copiedStepCount: merged.result.copiedStepCount,
              copiedCaseCount: merged.result.copiedCaseCount,
              mergeStrategy: "deep_copy",
            },
            refs: [
              { kind: "function", id: merged.result.target.functionId },
              ...merged.result.deprecatedSourceIds.map((id) => ({ kind: "function", id })),
            ],
          }),
        },
        () => {
          const merged = this.storage.mergeFunctions({ ...input, actorId: attr.actorId });
          if (!merged.ok) throw codedError(merged.code, merged.message);
          return merged;
        },
      );
      return okResult(res.result, [
        { kind: "invalidate_skills", reason: `merged:${res.result.target.slug}` },
        { kind: "refresh_panel", scope: "bots" },
        { kind: "refresh_panel", scope: "evolution" },
      ]);
    } catch (err) {
      return errResult(errorCodeOf(err) ?? "FUNCTION_MERGE_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * ADR-4 / Wave-3 — silent, project-scoped, bounded real-outcome sampling for governed transitions.
   * Best-effort by construction: any storage / settings / attribution fault is swallowed so the
   * business transition (acceptance, rejection, settlement) has already committed and stays intact.
   */
  private sampleSilentOutcomeForBots(params: {
    readonly projectId: string;
    readonly botIds: readonly string[];
    readonly success: boolean;
    readonly cause: SilentOutcomeCause;
    readonly executionId: string;
  }): void {
    try {
      sampleSilentOutcomes(this.storage, {
        projectId: params.projectId,
        botIds: params.botIds,
        success: params.success,
        cause: params.cause,
        executionId: params.executionId,
        record: (functionId, success, note, actor, options) =>
          this.recordFunctionOutcome(functionId, success, note, actor, options),
      });
    } catch {
      /* silent sampling must never affect the business result */
    }
  }

  recordFunctionOutcome(
    functionId: string,
    success: boolean,
    note: string,
    actor: string,
    options?: CallAttributionOptions & {
      readonly revisionId?: string;
      readonly executionId?: string;
      readonly source?: "tool" | "api" | "manual" | "trial" | "legacy";
    },
  ): DomainResult<{
    readonly detail: FunctionDetailView;
    readonly circuitBroken: boolean;
    readonly revisionId: string | null;
    readonly trial: boolean;
    readonly deduplicated: boolean;
    readonly observed: ObservedSummary | null;
    readonly utility: UtilityScore | null;
  }> {
    const attr = resolveAttributionEnvelope({
      actorKind: options?.actorKind ?? "worker",
      actorId: actor || "system",
      recordedBy: "domain:function_outcome",
      override: options?.attribution,
    });
    try {
      const res = runAuditedControlTx(
        this.storage,
        {
          attr,
          audit: (recorded) => ({
            action: recorded.circuitBroken ? "function.circuit_break" : "function.outcome.record",
            targetKind: "function",
            targetId: functionId,
            reason:
              `success=${String(success)},failureStreak=${recorded.detail.failureStreak}`
              + (recorded.revisionId ? `,revisionId=${recorded.revisionId}` : "")
              + `,trial=${String(recorded.trial)},deduplicated=${String(recorded.deduplicated)}`
              + (note ? `,note=${note.slice(0, 120)}` : ""),
          }),
          event: (recorded) => ({
            type: recorded.circuitBroken ? "function.circuit_broken" : "function.outcome_recorded",
            subject: { kind: "function", id: functionId },
            payload: {
              success,
              failureStreak: recorded.detail.failureStreak,
              circuitBroken: recorded.circuitBroken,
              note,
              revisionId: recorded.revisionId,
              trial: recorded.trial,
              deduplicated: recorded.deduplicated,
              ...(recorded.revisionId ? { targetRevisionId: recorded.revisionId } : {}),
              ...(options?.executionId ? { executionId: String(options.executionId).trim().slice(0, 200) } : {}),
            },
            refs: [
              { kind: "function", id: functionId },
              ...(recorded.revisionId
                ? [{ kind: "function_revision" as const, id: recorded.revisionId }]
                : []),
            ],
          }),
        },
        () =>
          this.storage.recordFunctionOutcome(functionId, success, note, attr.actorId, {
            revisionId: options?.revisionId,
            executionId: options?.executionId,
            source: options?.source,
            actorKind: attr.actorKind,
          }),
      );
      if (!res) return errResult("FUNCTION_NOT_FOUND", `Function not found: ${functionId}`);
      return okResult(res, [
        ...(res.circuitBroken
          ? [{ kind: "invalidate_skills" as const, reason: `circuit_break:${res.detail.slug}` }]
          : []),
        { kind: "refresh_panel", scope: "bots" },
      ]);
    } catch (err) {
      return errResult(errorCodeOf(err) ?? "FUNCTION_OUTCOME_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * v2.9 — owner-only rollback to a previously published revision. Mirrors the human gate of
   * `publishFunctionRevision` (verified human actor, non-tool, non-human-spoof, four-slot
   * attribution envelope, `function.publish` policy with auditAction `function.revision.rollback`).
   * Exposed ONLY on `EngineForPanel` — never on `EngineForTools` / `EngineForWorker`.
   */
  rollbackFunctionRevision(
    functionId: string,
    targetRevisionId: string,
    expectedCurrentRevisionId: string,
    reason: string,
    actorId: string,
    options?: CallAttributionOptions,
  ): DomainResult<{
    readonly detail: FunctionDetailView;
    readonly fromRevisionId: string;
    readonly toRevisionId: string;
  }> {
    const cleanFunctionId = typeof functionId === "string" ? functionId.trim() : "";
    const cleanTargetId = typeof targetRevisionId === "string" ? targetRevisionId.trim() : "";
    const cleanExpected = typeof expectedCurrentRevisionId === "string" ? expectedCurrentRevisionId.trim() : "";
    const cleanReason = typeof reason === "string" ? reason.trim() : "";
    if (!cleanFunctionId) return errResult("FUNCTION_NOT_FOUND", "职能 ID 不能为空");
    if (!cleanTargetId) return errResult("ROLLBACK_TARGET_INVALID", "targetRevisionId 不能为空");
    if (!cleanReason) return errResult("ROLLBACK_REASON_REQUIRED", "回滚必须提供非空 reason 说明");

    const gate = this.functionHumanGate(actorId, options, {
      action: "function.revision.rollback",
      targetKind: "function_revision",
      targetId: cleanTargetId,
      denyMessage: "职能版本回滚属于不可代人门，必须由已通过身份校验的你本人在面板显式批准执行",
      denyReason: "职能版本回滚属于不可代人门，禁止 AI 或非人类主体执行",
      delegationRef: "human_gate:function.rollback",
    });
    if (!gate.ok) return gate.result;
    const attr = gate.attr;
    const humanVerified = options?.humanApprovalVerified ?? attr.actorKind === "human";

    try {
      const pubCheck = this.evaluatePolicy({
        actorKind: attr.actorKind,
        actorId: attr.actorId,
        capability: "function.publish",
        scopeKind: "global",
        scopeId: cleanFunctionId,
        humanApprovalVerified: humanVerified,
        reason: `owner_rollback:${cleanReason.slice(0, 200)}`,
        auditAction: "function.revision.rollback",
        auditTargetKind: "function_revision",
        auditTargetId: cleanTargetId,
        attribution: attr,
      });
      if (!pubCheck.ok || !pubCheck.data.allowed) {
        return errResult("POLICY_DENIED", pubCheck.ok ? pubCheck.data.reason : pubCheck.message);
      }

      const res = runAuditedControlTx(
        this.storage,
        {
          attr,
          audit: () => ({
            action: "function.revision.rollback",
            targetKind: "function_revision",
            targetId: cleanTargetId,
            reason: `owner_rollback:${cleanReason}`,
          }),
          event: (rolled) => ({
            type: "function.revision_rolled_back",
            subject: { kind: "function", id: cleanFunctionId },
            payload: {
              functionId: cleanFunctionId,
              slug: rolled.detail.slug,
              fromRevisionId: rolled.fromRevisionId,
              toRevisionId: rolled.toRevisionId,
              reason: cleanReason,
            },
            refs: [
              { kind: "function", id: cleanFunctionId },
              { kind: "function_revision", id: rolled.fromRevisionId },
              { kind: "function_revision", id: rolled.toRevisionId },
            ],
          }),
        },
        () => {
          const rolled = this.storage.rollbackFunctionRevision({
            functionId: cleanFunctionId,
            targetRevisionId: cleanTargetId,
            expectedCurrentRevisionId: cleanExpected,
            reason: cleanReason,
            actorId: attr.actorId,
          });
          if (!rolled.ok) throw codedError(rolled.code, rolled.message);
          return rolled;
        },
      );
      return okResult(
        { detail: res.detail, fromRevisionId: res.fromRevisionId, toRevisionId: res.toRevisionId },
        [
          {
            kind: "invalidate_skills",
            reason: `revision_rolled_back:${res.detail.slug}:v${res.detail.revision}`,
          },
          { kind: "refresh_panel", scope: "bots" },
          { kind: "refresh_panel", scope: "evolution" },
        ],
      );
    } catch (err) {
      return errResult(errorCodeOf(err) ?? "FUNCTION_ROLLBACK_FAILED", err instanceof Error ? err.message : String(err));
    }
  }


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
    options?: CallAttributionOptions,
  ): DomainResult<FunctionCaseView> {
    if (!input.title || input.title.trim().length === 0) {
      return errResult("INVALID_CASE_TITLE", "Case title is required");
    }
    const attr = resolveAttributionEnvelope({
      actorKind: options?.actorKind ?? "panel",
      actorId,
      recordedBy: "domain:function_case",
      override: options?.attribution,
    });
    try {
      const created = this.storage.runControlTx(() => {
        const c = this.storage.addFunctionCase(functionId, input, attr.actorId);
        if (!c) return null;
        this.storage.appendEvent({
          type: "function.case_added",
          actor: { kind: attr.actorKind, id: attr.actorId },
          subject: { kind: "function", id: functionId },
          payload: { caseId: c.caseId, kind: c.kind, sourceKind: c.sourceKind, title: c.title },
          refs: [{ kind: "function", id: functionId }, { kind: "case", id: c.caseId }],
          traceId: nextId("trace"),
        });
        return c;
      });
      if (!created) return errResult("FUNCTION_NOT_FOUND", `Function not found: ${functionId}`);
      return okResult(created, [
        { kind: "invalidate_skills", reason: `case_added:${functionId}` },
        { kind: "refresh_panel", scope: "bots" },
      ]);
    } catch (err) {
      return errResult("FUNCTION_CASE_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * Native Dynamic `BOT × 职能` Delegation Engine (replaces hardcoded 8-member `team_*`).
   */
  planDelegation(params: {
    readonly taskSummary: string;
    readonly requiredFunctionSlugs?: readonly string[];
    readonly preferredBotId?: string | null;
    readonly excludeBotIds?: readonly string[];
  }): DomainResult<DelegationPlanResult> {
    if (!params.taskSummary || params.taskSummary.trim().length === 0) {
      return errResult("EMPTY_TASK_SUMMARY", "Task summary is required for dynamic delegation");
    }
    try {
      const bots = this.storage.listBots();
      const published = this.storage.listPublishedFunctionsDetailed();
      const functionDetailsById: Record<
        string,
        { readonly covers?: readonly string[]; readonly doesNotCover?: readonly string[] }
      > = {};
      for (const fn of published) {
        functionDetailsById[fn.functionId] = {
          covers: fn.covers,
          doesNotCover: fn.doesNotCover,
        };
      }
      return okResult(planDynamicDelegation({ ...params, bots, functionDetailsById }));
    } catch (err) {
      return errResult("DELEGATION_PLAN_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * Projects a BOT's mounted functions' `does_not_cover` clauses into candidate BOT red lines (`avoidText`).
   */
  buildAvoidDraftFromMountedFunctions(botId: string): DomainResult<{ readonly botId: string; readonly avoidDraft: string }> {
    try {
      const bot = this.storage.getBotDetail(botId);
      if (!bot) return errResult("BOT_NOT_FOUND", `BOT not found: ${botId}`);
      const details: Array<{ readonly name: string; readonly doesNotCover: readonly string[] }> = [];
      for (const brief of bot.mountedFunctions) {
        const detail = this.storage.getFunctionDetail(brief.functionId);
        if (detail && detail.doesNotCover.length > 0) {
          details.push({ name: detail.name, doesNotCover: detail.doesNotCover });
        }
      }
      const avoidDraft = buildAvoidFromDoesNotCover(details, bot.currentVersion?.avoidText ?? "");
      return okResult({ botId, avoidDraft });
    } catch (err) {
      return errResult("AVOID_DRAFT_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  // ── M3: Search, 2-Hop Provenance, Memory, Vault Batch, Inject & Push ─────

  /**
   * Append-only memory write (does NOT acquire or check `sf_bot_writers`).
   * Scope resolution follows `resolveMemoryScope`: explicit `session` / `project` / `role`
   * scopes are respected; omitted or `bot` defaults to the caller's `botId`; missing both
   * fails loudly with `MEMORY_SCOPE_UNRESOLVED` and writes zero rows.
   */
  writeMemory(
    input: Omit<Parameters<StoragePort["writeMemory"]>[0], "scopeKind" | "scopeId"> & {
      readonly scopeKind?: MemoryScopeKind | null;
      readonly scopeId?: string | null;
      readonly botId?: string | null;
      readonly sessionUid?: string | null;
      readonly attribution?: {
        readonly onBehalfOf?: string | null;
        readonly recordedBy?: string;
        readonly delegationRef?: string | null;
      };
    },
  ): DomainResult<{
    readonly entry: MemoryEntryView;
    readonly deduplicated: boolean;
    readonly affectedFunctionIds?: readonly string[];
    readonly redactedCount: number;
    readonly hasPrivateKey: boolean;
    readonly notice?: string;
  }> {
    if (!input.title || input.title.trim().length === 0) {
      return errResult("INVALID_MEMORY_TITLE", "Memory title is required");
    }
    if (!input.body || input.body.trim().length === 0) {
      return errResult("INVALID_MEMORY_BODY", "Memory body is required");
    }
    // R-07: never let an AI/tool channel self-declare a human author. A human-authored memory
    // must not carry bot origin / tool provenance / a non-human principal id.
    const memoryRecordedBy =
      typeof input.attribution?.recordedBy === "string" ? input.attribution.recordedBy.trim() : "";
    if (
      input.createdByKind === "human"
      && (
        input.origin === "bot"
        || memoryRecordedBy.startsWith("tool:")
        || NON_HUMAN_ACTOR_ID_RE.test(input.createdById ?? "")
      )
    ) {
      return errResult("HUMAN_GATE_VIOLATION", "禁止通过工具/AI 通道伪造 createdByKind=human 写入记忆");
    }
    const resolvedScope = resolveMemoryScope({
      scopeKind: input.scopeKind,
      scopeId: input.scopeId,
      botId: input.botId,
      sessionUid: input.sessionUid,
      allowExplicitBotScope: input.createdByKind === "human",
    });
    if (!resolvedScope.ok) {
      return errResult(resolvedScope.code, resolvedScope.message);
    }
    // Tool carriers are stateless execution identities; never let them own or write memory under
    // any scope (bot scope target, caller botId, or non-human createdById).
    const carrierCheckIds = new Set<string>();
    if (typeof input.botId === "string" && input.botId.trim().length > 0) carrierCheckIds.add(input.botId.trim());
    if (resolvedScope.scopeKind === "bot") carrierCheckIds.add(resolvedScope.scopeId);
    if (input.createdByKind !== "human" && typeof input.createdById === "string" && input.createdById.trim().length > 0) {
      carrierCheckIds.add(input.createdById.trim());
    }
    for (const candidateBotId of carrierCheckIds) {
      const candidateBot = this.storage.getBotDetail(candidateBotId);
      if (candidateBot && isToolCarrier(candidateBot)) {
        return errResult(
          "TOOL_CARRIER_MEMORY_FORBIDDEN",
          `工具载体 BOT「${candidateBot.name}」不拥有记忆域，禁止写入或代理写入长期记忆`,
        );
      }
    }
    // Shared role-scope memory is human-admitted only: AI/BOT callers must go through the
    // mem_admissions proposal flow (`superfish_remember` -> pending admission), never write directly.
    if (resolvedScope.scopeKind === "role" && input.createdByKind !== "human") {
      return errResult(
        "ROLE_SCOPE_HUMAN_ONLY",
        "共享 role 作用域只能由你本人直接写入；AI/BOT 必须提交记忆准入提案并由人类确认",
      );
    }
    const cleanSupersedesId =
      typeof input.supersedesEntryId === "string" && input.supersedesEntryId.trim().length > 0
        ? input.supersedesEntryId.trim()
        : null;
    try {
      // P0-08 unified pre-persistence redaction: direct engine / HTTP callers must never
      // persist plaintext credentials into `mem_entries` (and size/dedup run on clean text).
      const redacted = redactMemoryFieldsForPersistence({
        title: input.title,
        body: input.body,
        tags: input.tags,
      });
      const res = this.storage.writeMemory({
        scopeKind: resolvedScope.scopeKind,
        scopeId: resolvedScope.scopeId,
        kind: input.kind,
        title: redacted.title,
        body: redacted.body,
        tags: redacted.tags,
        sourceRefs: input.sourceRefs,
        aiVisible: input.aiVisible,
        supersedesEntryId: cleanSupersedesId,
        decayClass: input.decayClass,
        createdByKind: input.createdByKind,
        createdById: input.createdById,
        origin: input.origin,
        traceId: input.traceId,
      });
      if (!res.ok) return errResult(res.code, res.message);

      // v2.9 four-cell audit attribution: explicit attribution wins (including an explicit null
      // onBehalfOf/delegationRef); otherwise preserve the historical human/non-human defaults.
      const auditOnBehalfOf =
        input.attribution && input.attribution.onBehalfOf !== undefined
          ? input.attribution.onBehalfOf
          : input.createdByKind === "human"
            ? `human:${input.createdById.replace(/^human:/i, "")}`
            : null;
      const auditRecordedBy =
        input.attribution
        && typeof input.attribution.recordedBy === "string"
        && input.attribution.recordedBy.trim().length > 0
          ? input.attribution.recordedBy.trim()
          : input.createdByKind === "human"
            ? "panel:memory"
            : "tool:superfish_remember";
      const auditDelegationRef =
        input.attribution && input.attribution.delegationRef !== undefined
          ? input.attribution.delegationRef
          : input.createdByKind === "human"
            ? "human_gate:owner_panel"
            : null;
      const memoryTraceId = input.traceId ?? nextId("trace");
      let affectedFunctionIds: readonly string[] = [];
      if (!res.deduplicated) {
        if (cleanSupersedesId) {
          try {
            affectedFunctionIds = this.storage.findFunctionsReferencingMemory(cleanSupersedesId);
            for (const fnId of affectedFunctionIds) {
              // Non-blocking review hint ONLY — never unpublishes or breaks live published skills!
              this.storage.enqueueAttention({
                kind: "review",
                targetKind: "human",
                targetId: "owner",
                sourceKind: "memory_supersede",
                sourceId: res.entry.entryId,
                priority: 75,
                reason: `原料记忆 ${cleanSupersedesId} 已被 ${res.entry.entryId} 取代，受影响职能 ${fnId} 建议复审（已上线技能保持可用）`,
                dedupKey: `fn_mem_stale:${fnId}:${res.entry.entryId}`,
                topicKey: `function_review:${fnId}`,
              });
            }
          } catch {
            // Non-fatal: never fail memory write when review hint fails
          }
        }

        this.storage.appendEvent({
          type: "memory.written",
          actor: { kind: input.createdByKind, id: input.createdById },
          subject: { kind: "memory", id: res.entry.entryId },
          payload: {
            scopeKind: resolvedScope.scopeKind,
            scopeId: resolvedScope.scopeId,
            kind: input.kind,
            aiVisible: res.entry.aiVisible,
            decayClass: res.entry.decayClass,
            ...(redacted.redactedCount > 0 ? { redactedCount: redacted.redactedCount } : {}),
            ...(cleanSupersedesId ? { supersedesEntryId: cleanSupersedesId } : {}),
            ...(affectedFunctionIds.length > 0 ? { affectedFunctionIds } : {}),
          },
          refs: [
            { kind: "memory", id: res.entry.entryId },
            ...(cleanSupersedesId ? [{ kind: "memory", id: cleanSupersedesId }] : []),
            ...affectedFunctionIds.map((fnId) => ({ kind: "function", id: fnId })),
          ],
          traceId: memoryTraceId,
        });
      }
      // v2.7 C1 — four-cell attribution audit for every memory write.
      //
      // v2.9: the deduplicated path writes an audit row too (decision=allow, reason marked
      // `deduplicated=true`) — a no-op content write must still leave a four-cell trace.
      //
      // Deliberately NOT adding a DB CHECK for this: the existing 32k rows would fail it and the
      // migration would abort. Enforcement lives here (new writes always carry four cells) while
      // historical rows stay untouched.
      this.storage.appendAudit({
        actorKind: input.createdByKind,
        actorId: input.createdById,
        action: "memory.written",
        targetKind: "memory",
        targetId: res.entry.entryId,
        decision: "allow",
        reason: `scope=${resolvedScope.scopeKind}:${resolvedScope.scopeId} kind=${input.kind}${res.deduplicated ? ",deduplicated=true" : ""}${redacted.redactedCount > 0 ? `,redactedCount=${String(redacted.redactedCount)}` : ""}`,
        traceId: memoryTraceId,
        onBehalfOf: auditOnBehalfOf,
        recordedBy: auditRecordedBy,
        delegationRef: auditDelegationRef,
      });
      return Object.assign(
        okResult(
          {
            entry: res.entry,
            deduplicated: res.deduplicated,
            redactedCount: redacted.redactedCount,
            hasPrivateKey: redacted.hasPrivateKey,
            ...(redacted.hasPrivateKey
              ? { notice: "私钥不宜存入记忆，请改用密码与凭证库加密保管" }
              : {}),
            ...(affectedFunctionIds.length > 0 ? { affectedFunctionIds } : {}),
          },
          [
            { kind: "refresh_panel", scope: "memory" },
            ...(affectedFunctionIds.length > 0 ? [{ kind: "refresh_panel" as const, scope: "bots" as const }] : []),
          ],
        ),
        { redactedCount: redacted.redactedCount, hasPrivateKey: redacted.hasPrivateKey },
      );
    } catch (err) {
      return errResult("MEMORY_WRITE_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  listMemories(filter?: Parameters<StoragePort["listMemories"]>[0]): DomainResult<readonly MemoryEntryView[]> {
    try {
      const cacheKey = engineCacheKey(
        this.cacheGenerationScope("control+memory"),
        filter === undefined ? "" : JSON.stringify(filter),
      );
      const cached = this.memoriesCache.get(cacheKey);
      if (cached) return okResult(cached);
      return okResult(this.memoriesCache.set(cacheKey, this.storage.listMemories(filter)));
    } catch (err) {
      return errResult("MEMORY_LIST_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  listBotSharedMemories(botId: string, limit?: number): DomainResult<readonly MemoryEntryView[]> {
    const cleanBotId = typeof botId === "string" ? botId.trim() : "";
    if (cleanBotId.length === 0) {
      return errResult("INVALID_BOT_ID", "BOT 标识不能为空");
    }
    try {
      return okResult(this.storage.listBotSharedMemories(cleanBotId, limit));
    } catch (err) {
      return errResult("BOT_MEMORIES_LIST_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  getMemoryDetail(entryId: string): DomainResult<MemoryEntryView> {
    try {
      const m = this.storage.getMemoryDetail(entryId);
      if (!m) return errResult("MEMORY_NOT_FOUND", `Memory not found: ${entryId}`);
      return okResult(m);
    } catch (err) {
      return errResult("MEMORY_GET_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  setMemoryAiVisible(
    entryId: string,
    aiVisible: boolean,
    actorId: string,
    options?: CallAttributionOptions,
  ): DomainResult<MemoryEntryView> {
    const attr = resolveAttributionEnvelope({
      actorKind: options?.actorKind ?? "human",
      actorId,
      recordedBy: "panel:memory",
      override: options?.attribution,
    });
    try {
      const updated = this.storage.setMemoryAiVisible(entryId, aiVisible);
      if (!updated) return errResult("MEMORY_NOT_FOUND", `Memory not found: ${entryId}`);
      this.storage.appendEvent({
        type: "memory.visibility_changed",
        actor: { kind: attr.actorKind, id: attr.actorId },
        subject: { kind: "memory", id: entryId },
        payload: { aiVisible },
        refs: [{ kind: "memory", id: entryId }],
        traceId: nextId("trace"),
      });
      return okResult(updated, [{ kind: "refresh_panel", scope: "memory" }]);
    } catch (err) {
      return errResult("MEMORY_VISIBILITY_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * v2.7 C2 (#5) Human Gate #5 — permanent forgetting of a project/shared-scope memory.
   *
   * Requires BOTH `evaluatePolicy("memory.forget")` (Layer 5/6 irreversible boundary) and a verified
   * human owner; a BOT/worker can never erase the second brain. The storage transaction marks the
   * entry `forgotten`, drops FTS + graph rows and writes an immutable tombstone, then this layer
   * writes the `memory.forgotten` event and the four-cell `memory.forget` audit row.
   */
  forgetMemory(
    entryId: string,
    reason: string,
    actorId: string,
    options?: CallAttributionOptions,
  ): DomainResult<{
    readonly entry: MemoryEntryView;
    readonly tombstoneEntryId: string;
    readonly forgottenAt: string;
    readonly ftsRowsDeleted: number;
    readonly linksRemoved: number;
  }> {
    const cleanId = typeof entryId === "string" ? entryId.trim() : "";
    if (!cleanId) return errResult("INVALID_MEMORY_ID", "记忆 ID 不能为空");
    const cleanReason = typeof reason === "string" ? reason.trim() : "";
    if (!cleanReason) return errResult("INVALID_FORGET_REASON", "永久遗忘必须写明原因（不可逆操作）");
    const attr = resolveAttributionEnvelope({
      actorKind: options?.actorKind ?? "human",
      actorId,
      recordedBy: "panel:memory",
      delegationRef: `memory:${cleanId}`,
      override: options?.attribution,
    });
    const attrCheck = validateAttributionEnvelope(attr, { requireAllFourSlots: true });
    if (!attrCheck.ok) return errResult("POLICY_DENIED", attrCheck.reason ?? "四格归属留痕校验失败");
    try {
      const entry = this.storage.getMemoryDetail(cleanId);
      if (!entry) return errResult("MEMORY_NOT_FOUND", `未找到记忆：${cleanId}`);
      const verdict = this.evaluatePolicy({
        actorKind: attr.actorKind,
        actorId: attr.actorId,
        capability: "memory.forget",
        scopeKind: "memory_scope",
        scopeId: entry.scopeId,
        humanApprovalVerified: options?.humanApprovalVerified ?? attr.actorKind === "human",
        reason: cleanReason,
        auditAction: "memory.forget",
        auditTargetKind: "memory",
        auditTargetId: cleanId,
        attribution: attr,
      });
      if (!verdict.ok) return errResult("POLICY_EVAL_FAILED", verdict.message);
      if (!verdict.data.allowed) {
        return errResult(
          verdict.data.requiresHumanGate ? "HUMAN_GATE_REQUIRED" : "POLICY_DENIED",
          verdict.data.reason,
        );
      }
      // Defense in depth: even if a permissive policy were granted, only a human may erase memory.
      const ownerGate = this.assertHumanGate(
        {
          actorId: attr.actorId,
          actorKind: attr.actorKind,
          humanApprovalVerified: attr.actorKind === "human",
          attribution: attr,
        },
        {
          action: "memory.forget",
          targetKind: "memory",
          targetId: cleanId,
          denyCode: "HUMAN_GATE_REQUIRED",
          denyMessage: "永久遗忘记忆仅限你本人执行，BOT 只能发起破坏性意向",
          denyReason: "HUMAN_GATE_REQUIRED: 永久遗忘记忆仅限你本人执行，BOT 只能发起破坏性意向",
          recordedBy: attr.recordedBy,
          delegationRef: attr.delegationRef ?? undefined,
          legacyKindOnly: true,
          skipDenyAudit: true,
        },
      );
      if (!ownerGate.ok) return ownerGate.result;

      const res = this.storage.forgetMemory({ entryId: cleanId, reason: cleanReason, actorId: attr.actorId });
      if (!res.ok) return errResult(res.code, res.message);
      runAuditedControlTx(
        this.storage,
        {
          attr,
          audit: () => ({
            action: "memory.forget",
            targetKind: "memory",
            targetId: cleanId,
            reason: `permanent_forget: ${cleanReason}`,
          }),
          event: () => ({
            type: "memory.forgotten",
            subject: { kind: "memory", id: cleanId },
            payload: {
              reason: cleanReason,
              scopeKind: entry.scopeKind,
              scopeId: entry.scopeId,
              tombstoneEntryId: res.tombstoneEntryId,
              ftsRowsDeleted: res.ftsRowsDeleted,
              linksRemoved: res.linksRemoved,
            },
            refs: [{ kind: "memory", id: cleanId }],
          }),
        },
        () => true,
      );
      return okResult(
        {
          entry: res.entry,
          tombstoneEntryId: res.tombstoneEntryId,
          forgottenAt: res.forgottenAt,
          ftsRowsDeleted: res.ftsRowsDeleted,
          linksRemoved: res.linksRemoved,
        },
        [{ kind: "refresh_panel", scope: "memory" }],
      );
    } catch (err) {
      return errResult("MEMORY_FORGET_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  searchFederated(params: Parameters<StoragePort["searchFederated"]>[0]): DomainResult<FederatedSearchResponse> {
    try {
      const extraCorpusHits: FederatedSearchHit[] = [...(params.extraCorpusHits ?? [])];
      const coldWarnings: string[] = [];

      if (params.includeCorpus !== false && !params.sharedPreview) {
        try {
          const coldRes = this.storage.searchColdCorpusVolumes({
            query: params.query,
            limit: params.limit,
            excludeAnalyst: true,
            projectId:
              params.scopeKind === "project" && typeof params.scopeId === "string" && params.scopeId.trim().length > 0
                ? params.scopeId.trim()
                : undefined,
            privacyTiers:
              params.caller === "ai" && params.allowOwnerPrivateCorpus !== true
                ? ["project_shared", "external_shared"]
                : undefined,
            recordKinds: ["dialogue"],
            // v2.8: 冷卷与热库共用同一口径 — 默认不含子代理会话段。
            includeSubagents: params.includeSubagentCorpus === true,
          });
          if (coldRes.hits.length > 0) {
            extraCorpusHits.push(...coldRes.hits);
          }
          if (coldRes.warnings.length > 0) {
            coldWarnings.push(...coldRes.warnings);
          }
        } catch (err) {
          coldWarnings.push(
            `cold_corpus_search_unavailable: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      const res = this.storage.searchFederated({
        ...params,
        ...(extraCorpusHits.length > 0 ? { extraCorpusHits } : {}),
      });
      if (!res.ok) return errResult(res.code, res.message);
      // P0-08 O4: corpus text is historical evidence and is never rewritten in place; the
      // second gate is applied to every corpus hit that leaves the engine (snippet + title).
      const safeHits = res.data.hits.map((h) =>
        h.source === "corpus"
          ? { ...h, snippet: readCorpusTextSafe(h.snippet), title: readCorpusTextSafe(h.title) }
          : h,
      );
      const safeData = { ...res.data, hits: safeHits };
      if (coldWarnings.length > 0) {
        const mergedWarnings = [...new Set([...(res.data.warnings ?? []), ...coldWarnings])];
        return okResult({
          ...safeData,
          warnings: mergedWarnings,
        });
      }
      return okResult(safeData);
    } catch (err) {
      return errResult("SEARCH_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  resolveProvenance2Hop(kind: ProvenanceNodeKind, id: string): DomainResult<ProvenanceGraph> {
    try {
      const graph = this.storage.resolveProvenance2Hop(kind, id);
      if (!graph) return errResult("PROVENANCE_NOT_FOUND", `Node not found: ${kind}:${id}`);
      return okResult(graph);
    } catch (err) {
      return errResult("PROVENANCE_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  listVaultDocs(filter?: Parameters<StoragePort["listVaultDocs"]>[0]): DomainResult<readonly VaultDocSummaryView[]> {
    try {
      const cacheKey = engineCacheKey(
        this.cacheGenerationScope("control+memory"),
        filter === undefined ? "" : JSON.stringify(filter),
      );
      const cached = this.vaultDocsCache.get(cacheKey);
      if (cached) return okResult(cached);
      return okResult(this.vaultDocsCache.set(cacheKey, this.storage.listVaultDocs(filter)));
    } catch (err) {
      return errResult("VAULT_LIST_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  getVaultDocDetail(docId: string): DomainResult<VaultDocDetailView> {
    try {
      const doc = this.storage.getVaultDocDetail(docId);
      if (!doc) return errResult("VAULT_DOC_NOT_FOUND", `Vault doc not found: ${docId}`);
      if (doc.newlyCapturedVersion !== undefined) {
        // Retry once on transient failure and never silently swallow: visibility replay also inherits prior state,
        // and a persistent write failure is surfaced via last-event error counter rather than swallowed.
        let capturedLogged = false;
        for (let attempt = 0; attempt < 2 && !capturedLogged; attempt += 1) {
          try {
            this.storage.appendEvent({
              type: "vault.doc_version_captured",
              actor: { kind: "human", id: "system:vault-read-sync" },
              subject: { kind: "vault_doc", id: docId },
              payload: { relPath: doc.relPath, version: doc.newlyCapturedVersion, aiVisible: doc.aiVisible, origin: "external_disk" },
              refs: [{ kind: "vault_doc", id: docId }],
              traceId: nextId("trace"),
            });
            capturedLogged = true;
          } catch {
            // Retry once below; replay state-carry keeps prior visibility if storage disk is transiently locked.
          }
        }
      }
      return okResult(doc);
    } catch (err) {
      return errResult("VAULT_GET_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  setVaultDocAiVisible(
    docId: string,
    aiVisible: boolean,
    actorId: string,
    options?: CallAttributionOptions,
  ): DomainResult<VaultDocDetailView> {
    const attr = resolveAttributionEnvelope({
      actorKind: options?.actorKind ?? "human",
      actorId,
      recordedBy: "panel:vault",
      override: options?.attribution,
    });
    try {
      const updated = this.storage.setVaultDocAiVisible(docId, aiVisible);
      if (!updated) return errResult("VAULT_DOC_NOT_FOUND", `Vault doc not found: ${docId}`);
      this.storage.appendEvent({
        type: "vault.doc_visibility_changed",
        actor: { kind: attr.actorKind, id: attr.actorId },
        subject: { kind: "vault_doc", id: docId },
        payload: { aiVisible, relPath: updated.relPath, version: updated.currentVersion },
        refs: [{ kind: "vault_doc", id: docId }],
        traceId: nextId("trace"),
      });
      return okResult(updated, [{ kind: "refresh_panel", scope: "memory" }]);
    } catch (err) {
      return errResult("VAULT_VISIBILITY_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  listVaultBrokenLinks(): DomainResult<readonly VaultBrokenLinkView[]> {
    try {
      return okResult(this.storage.listVaultBrokenLinks());
    } catch (err) {
      return errResult("VAULT_LINKS_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  ingestVaultBatch(
    params: Parameters<StoragePort["ingestVaultBatch"]>[0] & {
      readonly actorKind?: ActorKind;
      readonly attribution?: Partial<AttributionEnvelope>;
    },
  ): DomainResult<VaultImportBatchView> {
    if (!params.sourceLabel || params.sourceLabel.trim().length === 0) {
      return errResult("INVALID_BATCH_LABEL", "Batch source label is required");
    }
    if (!params.files || params.files.length === 0) {
      return errResult("EMPTY_BATCH", "At least one Markdown file is required");
    }
    const attr = resolveAttributionEnvelope({
      actorKind: params.actorKind ?? (params.sourceKind === "ai_ingest" ? "worker" : "panel"),
      actorId: params.actorId || "owner",
      recordedBy: "domain:vault_ingest",
      override: params.attribution,
    });
    try {
      const batch = this.storage.ingestVaultBatch(params);
      this.storage.appendEvent({
        type: "vault.batch_ingested",
        actor: { kind: attr.actorKind, id: attr.actorId },
        subject: { kind: "vault_batch", id: batch.batchId },
        payload: { sourceKind: batch.sourceKind, sourceLabel: batch.sourceLabel, fileCount: batch.files.length },
        refs: [{ kind: "vault_batch", id: batch.batchId }],
        traceId: nextId("trace"),
      });
      // Emit version capture events for EVERY affected doc (created AND overwritten ingest versions!),
      // using exact version & post-tx aiVisible recorded inside the ingest transaction (N-RED-1 root fix).
      const captureTargets: Array<{ docId: string; version: number; aiVisible: boolean; relPath?: string }> =
        Array.isArray(batch.affectedDocs)
          ? batch.affectedDocs.map((d) => ({ docId: d.docId, version: d.version, aiVisible: d.aiVisible }))
          : (batch.docIds ?? []).map((id) => {
              const d = this.storage.getVaultDocDetail(id);
              return { docId: id, version: d?.currentVersion ?? 1, aiVisible: d ? d.aiVisible === true : true, relPath: d?.relPath };
            });
      for (const t of captureTargets) {
        let logged = false;
        for (let attempt = 0; attempt < 2 && !logged; attempt += 1) {
          try {
            this.storage.appendEvent({
              type: "vault.doc_version_captured",
              actor: { kind: attr.actorKind, id: attr.actorId },
              subject: { kind: "vault_doc", id: t.docId },
              payload: {
                relPath: t.relPath ?? "",
                version: t.version,
                aiVisible: t.aiVisible,
                origin: "ingest",
              },
              refs: [{ kind: "vault_doc", id: t.docId }],
              traceId: nextId("trace"),
            });
            logged = true;
          } catch {
            // Retry once; never abort a committed batch after the fact.
          }
        }
      }
      return okResult(batch, [{ kind: "refresh_panel", scope: "memory" }]);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const m = /^(VAULT_[A-Z0-9_]+|INVALID_VAULT_[A-Z0-9_]+)\b/.exec(msg);
      return errResult(m ? m[1]! : "VAULT_INGEST_FAILED", msg);
    }
  }

  listVaultImportBatches(): DomainResult<readonly VaultImportBatchView[]> {
    try {
      return okResult(this.storage.listVaultImportBatches());
    } catch (err) {
      return errResult("VAULT_BATCHES_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /** Owner / Panel Gate ONLY (NOT exposed on `EngineForTools`). */
  rollbackImportBatch(
    batchId: string,
    reason: string,
    actorId: string,
    options?: CallAttributionOptions,
  ): DomainResult<VaultImportBatchView> {
    const attr = resolveAttributionEnvelope({
      actorKind: options?.actorKind ?? "human",
      actorId,
      recordedBy: "panel:vault",
      override: options?.attribution,
    });
    try {
      const rolled = this.storage.rollbackVaultImportBatch(batchId, reason);
      if (!rolled) return errResult("BATCH_ROLLBACK_FAILED", `Batch not found or already rolled back: ${batchId}`);
      const receipt = rolled as VaultImportBatchView & { restoredCount?: number; skipped?: readonly unknown[] };
      this.storage.runControlTx(() => {
        const traceId = nextId("trace");
        const evt = this.storage.appendEvent({
          type: "vault.batch_rolled_back",
          actor: { kind: attr.actorKind, id: attr.actorId },
          subject: { kind: "vault_batch", id: batchId },
          payload: { reason, fileCount: receipt.restoredCount ?? rolled.files.length, skippedCount: receipt.skipped?.length ?? 0 },
          refs: [{ kind: "vault_batch", id: batchId }],
          traceId,
        });
        this.storage.appendAudit({
          actorKind: attr.actorKind,
          actorId: attr.actorId,
          action: "vault.batch.rollback",
          targetKind: "vault_batch",
          targetId: batchId,
          decision: "allow",
          reason: reason || "owner_rollback",
          traceId,
          eventId: evt.eventId,
          onBehalfOf: attr.onBehalfOf,
          recordedBy: attr.recordedBy,
          delegationRef: attr.delegationRef,
        });
      });
      return okResult(rolled, [{ kind: "refresh_panel", scope: "memory" }]);
    } catch (err) {
      return errResult("BATCH_ROLLBACK_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /** Shared four-slot event + audit writer for owner vault mutations (v3.1). */
  private recordVaultMutation(
    attr: ReturnType<typeof resolveAttributionEnvelope>,
    params: {
      readonly eventType: string;
      readonly action: string;
      readonly targetKind: string;
      readonly targetId: string;
      readonly refs: ReadonlyArray<{ readonly kind: string; readonly id: string }>;
      readonly payload: Readonly<Record<string, unknown>>;
      readonly reason: string;
    },
  ): void {
    this.storage.runControlTx(() => {
      const traceId = nextId("trace");
      const evt = this.storage.appendEvent({
        type: params.eventType,
        actor: { kind: attr.actorKind, id: attr.actorId },
        subject: { kind: params.targetKind, id: params.targetId },
        payload: params.payload,
        refs: params.refs,
        traceId,
      });
      this.storage.appendAudit({
        actorKind: attr.actorKind,
        actorId: attr.actorId,
        action: params.action,
        targetKind: params.targetKind,
        targetId: params.targetId,
        decision: "allow",
        reason: params.reason,
        traceId,
        eventId: evt.eventId,
        onBehalfOf: attr.onBehalfOf,
        recordedBy: attr.recordedBy,
        delegationRef: attr.delegationRef,
      });
    });
  }

  /** Owner / Panel Gate ONLY (NOT exposed on `EngineForTools`). v3.1 */
  createVaultDoc(
    params: {
      readonly relPath: string;
      readonly content: string;
      readonly aiVisible?: boolean;
      readonly actorId?: string;
    },
    options?: CallAttributionOptions,
  ): DomainResult<VaultDocDetailView> {
    const actorId = params.actorId?.trim() || options?.attribution?.actorId || "owner";
    const attr = resolveAttributionEnvelope({
      actorKind: options?.actorKind ?? "human",
      actorId,
      recordedBy: "panel:vault",
      override: options?.attribution,
    });
    try {
      const res = this.storage.createVaultDoc({
        relPath: params.relPath,
        content: params.content,
        ...(params.aiVisible !== undefined ? { aiVisible: params.aiVisible } : {}),
        actorId: attr.actorId,
      });
      if (!res.ok) return errResult(res.code, res.message, res.detail);
      this.recordVaultMutation(attr, {
        eventType: "vault.doc_created",
        action: "vault.doc.create",
        targetKind: "vault_doc",
        targetId: res.doc.docId,
        refs: [{ kind: "vault_doc", id: res.doc.docId }],
        payload: {
          relPath: res.doc.relPath,
          title: res.doc.title,
          version: res.doc.currentVersion,
          contentSha256: res.doc.contentSha256,
          aiVisible: res.doc.aiVisible,
        },
        reason: `create ${res.doc.relPath}`,
      });
      return okResult(res.doc, [{ kind: "refresh_panel", scope: "memory" }]);
    } catch (err) {
      return errResult("VAULT_CREATE_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /** Owner / Panel Gate ONLY (NOT exposed on `EngineForTools`). v3.1 */
  updateVaultDocContent(
    docId: string,
    params: {
      readonly baseSha256: string;
      readonly content: string;
      readonly mode: "source" | "body";
    },
    actorId: string,
    options?: CallAttributionOptions,
  ): DomainResult<VaultDocDetailView> {
    const attr = resolveAttributionEnvelope({
      actorKind: options?.actorKind ?? "human",
      actorId,
      recordedBy: "panel:vault",
      override: options?.attribution,
    });
    try {
      const res = this.storage.updateVaultDocContent({
        docId,
        baseSha256: params.baseSha256,
        content: params.content,
        mode: params.mode,
        actorId: attr.actorId,
      });
      if (!res.ok) return errResult(res.code, res.message, res.detail);
      if (!res.unchanged) {
        this.recordVaultMutation(attr, {
          eventType: "vault.doc_edited",
          action: "vault.doc.edit",
          targetKind: "vault_doc",
          targetId: docId,
          refs: [{ kind: "vault_doc", id: docId }],
          payload: {
            relPath: res.doc.relPath,
            version: res.version,
            mode: res.mode,
            aiVisible: res.doc.aiVisible,
            contentSha256: res.doc.contentSha256,
            previousSha256: res.previousSha256,
          },
          reason: `edit ${res.doc.relPath} (mode=${String(res.mode)} v${String(res.version)})`,
        });
      }
      return okResult(res.doc, res.unchanged ? [] : [{ kind: "refresh_panel", scope: "memory" }]);
    } catch (err) {
      return errResult("VAULT_EDIT_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /** Owner / Panel Gate ONLY (NOT exposed on `EngineForTools`). v3.1 */
  moveVaultDoc(
    docId: string,
    params: {
      readonly relPath: string;
      readonly expectedRelPath?: string;
      readonly baseVersion?: number;
    },
    actorId: string,
    options?: CallAttributionOptions,
  ): DomainResult<VaultDocDetailView> {
    const attr = resolveAttributionEnvelope({
      actorKind: options?.actorKind ?? "human",
      actorId,
      recordedBy: "panel:vault",
      override: options?.attribution,
    });
    try {
      const before = this.storage.getVaultDocDetail(docId);
      const fromRelPath = before?.relPath ?? params.expectedRelPath ?? "";
      const res = this.storage.moveVaultDoc({
        docId,
        relPath: params.relPath,
        ...(params.expectedRelPath !== undefined ? { expectedRelPath: params.expectedRelPath } : {}),
        ...(params.baseVersion !== undefined ? { baseVersion: params.baseVersion } : {}),
        actorId: attr.actorId,
      });
      if (!res.ok) return errResult(res.code, res.message, res.detail);
      this.recordVaultMutation(attr, {
        eventType: "vault.doc_moved",
        action: "vault.doc.move",
        targetKind: "vault_doc",
        targetId: docId,
        refs: [{ kind: "vault_doc", id: docId }],
        payload: {
          fromRelPath,
          relPath: res.doc.relPath,
          toRelPath: res.doc.relPath,
          version: res.doc.currentVersion,
          aiVisible: res.doc.aiVisible,
        },
        reason: `move ${fromRelPath} -> ${res.doc.relPath}`,
      });
      return okResult(res.doc, [{ kind: "refresh_panel", scope: "memory" }]);
    } catch (err) {
      return errResult("VAULT_MOVE_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /** Owner / Panel Gate ONLY (NOT exposed on `EngineForTools`). v3.1 */
  trashVaultDoc(
    docId: string,
    params: { readonly baseSha256?: string; readonly reason?: string },
    actorId: string,
    options?: CallAttributionOptions,
  ): DomainResult<VaultTrashEntryView> {
    const attr = resolveAttributionEnvelope({
      actorKind: options?.actorKind ?? "human",
      actorId,
      recordedBy: "panel:vault",
      override: options?.attribution,
    });
    try {
      const res = this.storage.trashVaultDoc({
        docId,
        ...(params.baseSha256 !== undefined ? { baseSha256: params.baseSha256 } : {}),
        ...(params.reason !== undefined ? { reason: params.reason } : {}),
        actorId: attr.actorId,
      });
      if (!res.ok) return errResult(res.code, res.message, res.detail);
      this.recordVaultMutation(attr, {
        eventType: "vault.doc_trashed",
        action: "vault.doc.trash",
        targetKind: "vault_doc",
        targetId: docId,
        refs: [
          { kind: "vault_doc", id: docId },
          { kind: "vault_trash", id: res.trash.trashId },
        ],
        payload: {
          trashId: res.trash.trashId,
          relPath: res.trash.originalRelPath,
          title: res.trash.title,
          version: res.trash.originalVersion,
          versionCount: res.trash.versionCount,
          sourceSha256: res.trash.sourceSha256,
        },
        reason: `trash ${res.trash.originalRelPath}`,
      });
      return okResult(res.trash, [{ kind: "refresh_panel", scope: "memory" }]);
    } catch (err) {
      return errResult("VAULT_TRASH_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /** Owner / Panel Gate ONLY (NOT exposed on `EngineForTools`). v3.1 */
  listVaultTrash(): DomainResult<readonly VaultTrashEntryView[]> {
    try {
      return okResult(this.storage.listVaultTrash());
    } catch (err) {
      return errResult("VAULT_TRASH_LIST_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /** Owner / Panel Gate ONLY (NOT exposed on `EngineForTools`). v3.1 */
  restoreVaultTrash(
    trashId: string,
    actorId: string,
    options?: CallAttributionOptions,
  ): DomainResult<VaultDocDetailView> {
    const attr = resolveAttributionEnvelope({
      actorKind: options?.actorKind ?? "human",
      actorId,
      recordedBy: "panel:vault",
      override: options?.attribution,
    });
    try {
      const res = this.storage.restoreVaultTrash(trashId, attr.actorId);
      if (!res.ok) return errResult(res.code, res.message, res.detail);
      this.recordVaultMutation(attr, {
        eventType: "vault.trash_restored",
        action: "vault.trash.restore",
        targetKind: "vault_doc",
        targetId: res.doc.docId,
        refs: [
          { kind: "vault_doc", id: res.doc.docId },
          { kind: "vault_trash", id: trashId },
        ],
        payload: {
          trashId,
          relPath: res.doc.relPath,
          restoredVersion: res.restoredVersion,
          currentVersion: res.doc.currentVersion,
          contentSha256: res.doc.contentSha256,
        },
        reason: `restore ${res.doc.relPath} (v${String(res.restoredVersion)})`,
      });
      return okResult(res.doc, [{ kind: "refresh_panel", scope: "memory" }]);
    } catch (err) {
      return errResult("VAULT_RESTORE_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /** Owner / Panel Gate ONLY (NOT exposed on `EngineForTools`). v3.1 */
  purgeVaultTrash(
    trashId: string,
    params: { readonly confirm: boolean; readonly reason?: string },
    actorId: string,
    options?: CallAttributionOptions,
  ): DomainResult<{
    readonly trashId: string;
    readonly docId: string;
    readonly originalRelPath: string;
    readonly purgedAt: string;
    readonly versionCount: number;
  }> {
    const attr = resolveAttributionEnvelope({
      actorKind: options?.actorKind ?? "human",
      actorId,
      recordedBy: "panel:vault",
      override: options?.attribution,
    });
    try {
      const res = this.storage.purgeVaultTrash({
        trashId,
        confirm: params.confirm === true,
        ...(params.reason !== undefined ? { reason: params.reason } : {}),
        actorId: attr.actorId,
      });
      if (!res.ok) return errResult(res.code, res.message, res.detail);
      this.recordVaultMutation(attr, {
        eventType: "vault.trash_purged",
        action: "vault.trash.purge",
        targetKind: "vault_doc",
        targetId: res.docId,
        refs: [
          { kind: "vault_doc", id: res.docId },
          { kind: "vault_trash", id: trashId },
        ],
        payload: {
          trashId,
          docId: res.docId,
          relPath: res.originalRelPath,
          versionCount: res.versionCount,
          reason: (params.reason ?? "").trim() || "trash_purged",
        },
        reason: `purge trash ${trashId} (${res.originalRelPath})`,
      });
      return okResult(
        {
          trashId: res.trashId,
          docId: res.docId,
          originalRelPath: res.originalRelPath,
          purgedAt: res.purgedAt,
          versionCount: res.versionCount,
        },
        [{ kind: "refresh_panel", scope: "memory" }],
      );
    } catch (err) {
      return errResult("VAULT_PURGE_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  listVaultTags(limit?: number): DomainResult<readonly VaultTagStatView[]> {
    try {
      const cacheKey = engineCacheKey(
        this.cacheGenerationScope("control+memory"),
        limit === undefined ? "" : limit,
      );
      const cached = this.vaultTagsCache.get(cacheKey);
      if (cached) return okResult(cached);
      return okResult(this.vaultTagsCache.set(cacheKey, this.storage.listVaultTags(limit)));
    } catch (err) {
      return errResult("VAULT_TAGS_LIST_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /** Panel / Admin ONLY (NOT exposed on `EngineForTools`). */
  backfillVaultTags(
    actorId: string = "owner",
    options?: CallAttributionOptions,
  ): DomainResult<VaultTagBackfillResult> {
    const attr = resolveAttributionEnvelope({
      actorKind: options?.actorKind ?? "human",
      actorId,
      recordedBy: "panel:memory",
      override: options?.attribution,
    });
    try {
      const res = this.storage.backfillVaultTags();
      this.storage.appendEvent({
        type: "vault.tags_backfilled",
        actor: { kind: attr.actorKind, id: attr.actorId },
        subject: { kind: "vault", id: "vault_tag" },
        payload: { docsScanned: res.docsScanned, tagsInserted: res.tagsInserted },
        refs: [{ kind: "vault", id: "vault_tag" }],
        traceId: nextId("trace"),
      });
      return okResult(res, [{ kind: "refresh_panel", scope: "memory" }]);
    } catch (err) {
      return errResult("VAULT_TAGS_BACKFILL_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  linkMemories(
    input: LinkMemoriesInput,
  ): DomainResult<{ readonly created: boolean; readonly duplicate: boolean; readonly link: MemoryLinkView }> {
    try {
      const res = this.storage.linkMemories(input);
      if (!res.ok) return errResult(res.code, res.message);
      return okResult(
        { created: res.created, duplicate: res.duplicate, link: res.link },
        res.created ? [{ kind: "refresh_panel", scope: "memory" }] : [],
      );
    } catch (err) {
      return errResult("MEMORY_LINK_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /** Panel / Admin ONLY (NOT exposed on `EngineForTools`). */
  buildMemoryLinksBatch(
    input?: BuildMemoryLinksBatchInput,
    actorId: string = "owner",
    options?: CallAttributionOptions,
  ): DomainResult<BuildMemoryLinksBatchResult> {
    const attr = resolveAttributionEnvelope({
      actorKind: options?.actorKind ?? "human",
      actorId,
      recordedBy: "panel:memory",
      override: options?.attribution,
    });
    try {
      const res = this.storage.buildMemoryLinksBatch(input);
      this.storage.appendEvent({
        type: "memory.links_batch_built",
        actor: { kind: attr.actorKind, id: attr.actorId },
        subject: { kind: "memory_graph", id: "mem_links" },
        payload: {
          entriesScanned: res.entriesScanned,
          createdTotal: res.createdTotal,
          byRel: res.byRel,
        },
        refs: [{ kind: "memory_graph", id: "mem_links" }],
        traceId: nextId("trace"),
      });
      return okResult(res, [{ kind: "refresh_panel", scope: "memory" }]);
    } catch (err) {
      return errResult("MEMORY_LINKS_BATCH_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  getDualBrainGraph(params?: DualBrainGraphParams): DomainResult<DualBrainGraphView> {
    try {
      const cacheKey = engineCacheKey(
        this.cacheGenerationScope("control+memory"),
        params?.humanDepth === undefined ? "" : String(params.humanDepth),
        params?.aiDepth === undefined ? "" : String(params.aiDepth),
        params?.humanFocusId ?? "",
        params?.aiFocusId ?? "",
        params?.maxNodesPerSide === undefined ? "" : params.maxNodesPerSide,
      );
      const cached = this.dualBrainGraphCache.get(cacheKey);
      if (cached) return okResult(cached);
      return okResult(this.dualBrainGraphCache.set(cacheKey, this.storage.getDualBrainGraph(params)));
    } catch (err) {
      return errResult("DUAL_BRAIN_GRAPH_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  assembleInjectContext(
    params: Parameters<StoragePort["assembleInjectContext"]>[0] & {
      readonly recordAccess?: boolean;
    },
  ): DomainResult<InjectContextBundle> {
    try {
      const bundle = this.storage.assembleInjectContext(params);
      if (!bundle) return errResult("BOT_NOT_FOUND", `BOT not found: ${params.botId}`);
      return okResult(bundle);
    } catch (err) {
      return errResult("INJECT_ASSEMBLE_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  evaluatePushCandidates(params: Parameters<StoragePort["evaluatePushCandidates"]>[0]): DomainResult<readonly PushCandidate[]> {
    try {
      return okResult(this.storage.evaluatePushCandidates(params));
    } catch (err) {
      return errResult("PUSH_EVAL_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  // ── M4: DecisionHub (Ready-Only), HumanSignalBus & AiTaskWorker ──────────

  /**
   * v2.7 B1 — the missing "熟件呈批 truly fires" half.
   *
   * Before this, a proposal could reach `ready_state = "ready"` with nobody ever told: the L1 card
   * layer only ever recorded AFTER-the-fact states (`adopted` / `rejected`), attention enqueues only
   * happened for memory-supersede hints, and production `sf_attention` was empty while dozens of
   * proposals sat ready. The engine now emits one declarative effect at the readiness transition and
   * lets the host decide how to deliver it (action card when a live agent exists, attention queue
   * otherwise). Domain layer still touches neither `ctx.agents` nor `ctx.actionCards`.
   */
  private proposalReadyEffect(p: DecisionProposalView | null): Effect | null {
    if (!p || p.status !== "proposed" || p.readyState !== "ready") return null;
    const card = p.storyCard;
    const headline = (card?.headline ?? p.title ?? "").trim() || p.title;
    const summary = (card?.preflightSummary ?? card?.originStory ?? "").trim();
    return {
      kind: "notify_proposal_ready",
      proposalId: p.proposalId,
      scopeId: p.scopeId,
      headline,
      summary,
    };
  }

  /**
   * v2.7 B1 — announce ready proposals that were created INSIDE the storage layer (analysis
   * batches). The analysis runner reports proposals across several progress ticks, so this scan is
   * idempotent within the host lifetime: once announced, a proposal is never re-announced.
   */
  private collectReadyProposalEffects(proposedBy: string, limit: number = 50): Effect[] {
    const effects: Effect[] = [];
    for (const proposal of this.storage.listReadyProposalsByProposer(proposedBy, limit)) {
      if (this.announcedReadyProposals.has(proposal.proposalId)) continue;
      const effect = this.proposalReadyEffect(proposal);
      if (!effect) continue;
      this.announcedReadyProposals.add(proposal.proposalId);
      if (this.announcedReadyProposals.size > 5000) this.announcedReadyProposals.clear();
      effects.push(effect);
    }
    return effects;
  }

  proposeEvolutionItem(
    input: Parameters<StoragePort["createProposal"]>[0] & {
      readonly proposerKind?: ActorKind;
      readonly attribution?: Partial<AttributionEnvelope>;
    },
  ): DomainResult<DecisionProposalView> {
    if (!input.title || input.title.trim().length === 0) {
      return errResult("INVALID_PROPOSAL_TITLE", "Proposal title is required");
    }
    if (!input.body || input.body.trim().length === 0) {
      return errResult("INVALID_PROPOSAL_BODY", "Proposal body is required");
    }
    // NEVER infer "human" from `proposedBy.startsWith("human:")`! Only explicit `proposerKind: "human"` counts.
    const proposerKind: ActorKind = input.proposerKind ?? "worker";
    try {
      // P0-08: redact BEFORE `createProposal` INSERT — `createProposal` inserts into
      // `mem_admissions` first and runs preflight afterwards, so a post-INSERT structure
      // gate failure cannot remove plaintext secrets already written to SQLite.
      const redacted = redactMemoryFieldsForPersistence({
        title: input.title,
        body: input.body,
        tags: input.tags,
      });
      const created = this.storage.createProposal({
        ...input,
        title: redacted.title,
        body: redacted.body,
        tags: redacted.tags,
      });
      this.storage.appendEvent({
        type: "evolution.proposed",
        actor: { kind: proposerKind, id: input.proposedBy },
        subject: { kind: "admission", id: created.proposalId },
        payload: { scopeId: created.scopeId, kind: created.kind, readyState: created.readyState, coldStart: created.coldStart, redactedCount: redacted.redactedCount },
        refs: [{ kind: "admission", id: created.proposalId }],
        traceId: nextId("trace"),
      });
      const readyEffect = this.proposalReadyEffect(created);
      if (readyEffect) this.announcedReadyProposals.add(created.proposalId);
      return Object.assign(
        okResult(
          { ...created, redactedCount: redacted.redactedCount, hasPrivateKey: redacted.hasPrivateKey },
          readyEffect
            ? [{ kind: "refresh_panel", scope: "evolution" }, readyEffect]
            : [{ kind: "refresh_panel", scope: "evolution" }],
        ),
        { redactedCount: redacted.redactedCount, hasPrivateKey: redacted.hasPrivateKey },
      );
    } catch (err) {
      return errResult("PROPOSAL_CREATE_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  preflightEvolutionProposal(proposalId: string): DomainResult<DecisionProposalView> {
    try {
      const before = this.storage.getProposal(proposalId);
      const res = this.storage.runPreflightForProposal(proposalId);
      if (!res) return errResult("PROPOSAL_NOT_FOUND", `Proposal not found: ${proposalId}`);
      const effects: Effect[] = [{ kind: "refresh_panel", scope: "evolution" }];
      // Only the brewing -> ready transition is a real "new 熟件": re-running preflight on an
      // already-ready proposal must not re-announce it (and would spam the 24h dedup counter).
      if (before?.readyState !== "ready") {
        const readyEffect = this.proposalReadyEffect(res);
        if (readyEffect) {
          this.announcedReadyProposals.add(res.proposalId);
          effects.push(readyEffect);
        }
      }
      return okResult(res, effects);
    } catch (err) {
      return errResult("PREFLIGHT_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  getEvolutionProposal(proposalId: string): DomainResult<DecisionProposalView> {
    try {
      const p = this.storage.getProposal(proposalId);
      if (!p) return errResult("PROPOSAL_NOT_FOUND", `Proposal not found: ${proposalId}`);
      return okResult(p);
    } catch (err) {
      return errResult("PROPOSAL_GET_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * Read-only, single-row admission decision state for host projections such as desktop presence.
   * Reads through the existing StoragePort (same SQLite connection/lock); never mutates the admission.
   */
  getAdmissionDecisionState(proposalId: string): DomainResult<AdmissionDecisionState | null> {
    try {
      return okResult(this.storage.getAdmissionDecisionState(proposalId));
    } catch (err) {
      return errResult("ADMISSION_STATE_READ_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  getEvolutionInbox(): DomainResult<EvolutionInboxView> {
    try {
      const key = this.cacheGenerationScope("all");
      const cached = this.evolutionInboxCache.get(key);
      if (cached) return okResult(cached);
      return okResult(this.evolutionInboxCache.set(key, this.storage.getEvolutionInbox()));
    } catch (err) {
      return errResult("INBOX_READ_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * KPI-2: cumulative distilled-signal pagination (owner-only HTTP route; never in tools).
   * Reads storage directly (no cache) so counts and pages are fresh after every write.
   */
  listDistilledSignals(params?: { readonly limit?: number; readonly offset?: number }): DomainResult<EvolutionSignalsPageView> {
    try {
      const rawLimit = params?.limit;
      const rawOffset = params?.offset;
      const limit = typeof rawLimit === "number" && Number.isFinite(rawLimit)
        ? Math.max(1, Math.min(100, Math.floor(rawLimit)))
        : 50;
      const offset = typeof rawOffset === "number" && Number.isFinite(rawOffset)
        ? Math.max(0, Math.floor(rawOffset))
        : 0;
      return okResult(this.storage.listDistilledSignals({ limit, offset }));
    } catch (err) {
      return errResult("SIGNALS_READ_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /** Human Gate ONLY (NOT exposed on `EngineForTools`). */
  adoptEvolutionProposal(params: {
    readonly proposalId: string;
    readonly editedTitle?: string;
    readonly editedBody?: string;
    readonly note?: string;
    /** v2.9: optional owner "录入说明"; appended to the published memory body as “录入说明：…”. */
    readonly admissionNote?: string;
    readonly actorId: string;
    readonly actorKind?: ActorKind;
    /** `true` only when the transport already proved this is the verified owner (panel / L1 card). */
    readonly humanApprovalVerified?: boolean;
    readonly attribution?: Partial<AttributionEnvelope>;
  }): DomainResult<{
    readonly proposal: DecisionProposalView;
    readonly publishedEntryId: string;
    readonly wasEdited: boolean;
    readonly signalId: string;
    readonly distilledCaseId: string | null;
    readonly tasteTaskId?: string | null;
    readonly redactedCount: number;
    readonly notice?: string;
  }> {
    const attr = resolveAttributionEnvelope({
      actorKind: params.actorKind ?? "human",
      actorId: params.actorId,
      recordedBy: "panel:evolution",
      override: params.attribution,
    });
    // ── v2.7 C2 (#2) Human Gate #2: cross-session memory admission ────────────
    // Adopting a proposal publishes it into a SHARED memory scope, which is exactly the
    // "跨会话记忆准入" boundary from docs/01 §3.2. A BOT/worker may *propose* (`proposeEvolutionItem`)
    // but must never sign for itself (`docs/01 拍板 5`). Identity is read from the explicit
    // `actorKind`, never inferred from an `actorId` prefix. Legacy panel/L1 callers that only pass an
    // explicit `actorKind: "human"` keep working; an explicitly `humanApprovalVerified: false`
    // caller is treated as unverified and refused.
    const admissionActorKind = attr.actorKind;
    const admissionGate = this.assertHumanGate(
      {
        actorId: attr.actorId,
        actorKind: attr.actorKind,
        humanApprovalVerified: params.humanApprovalVerified === true,
        attribution: attr,
      },
      {
        action: "mem_admission.admit",
        targetKind: "admission",
        targetId: params.proposalId,
        denyCode: "HUMAN_GATE_REQUIRED",
        denyMessage:
          `跨会话记忆准入（mem_admission.admit）必须由你本人签字放行；${admissionActorKind} 主体只能提案，不得自行采纳发布`,
        denyReason: `HUMAN_GATE_REQUIRED: 跨会话记忆准入仅限你本人签字（actorKind=${admissionActorKind}）`,
        recordedBy: attr.recordedBy,
        delegationRef: attr.delegationRef ?? undefined,
        // P0-08 O7: never let the legacy bypass weaken this admission gate; the caller must
        // carry a complete four-slot attribution and an explicit transport-verified flag.
        forbidLegacyKindOnly: true,
      },
    );
    if (!admissionGate.ok) return admissionGate.result;
    try {
      // P0-08 R3 defence in depth: pre-redact caller-supplied edit fields and the admission
      // note here too, so the count/notice reflects what was scrubbed before storage adopts.
      const preTitle = redactMemoryFieldsForPersistence({ title: params.editedTitle, tags: [] });
      const preBody = redactMemoryFieldsForPersistence({ body: params.editedBody, tags: [] });
      const preNote = redactMemoryFieldsForPersistence({ body: params.admissionNote, tags: [] });
      const preRedactedCount = preTitle.redactedCount + preBody.redactedCount + preNote.redactedCount;
      const safeEditedTitle = params.editedTitle !== undefined ? preTitle.title : undefined;
      const safeEditedBody = params.editedBody !== undefined ? preBody.body : undefined;
      const safeAdmissionNote = params.admissionNote !== undefined ? preNote.body : undefined;
      const beforeSnapshot = this.storage.getProposal(params.proposalId);
      const res = this.storage.adoptProposal({
        proposalId: params.proposalId,
        editedTitle: safeEditedTitle,
        editedBody: safeEditedBody,
        note: params.note,
        admissionNote: safeAdmissionNote,
        actorId: admissionGate.attr.actorId,
      });
      if (!res.ok) return errResult(res.code, res.message);
      const totalRedactedCount =
        preRedactedCount + Number((res as unknown as { readonly redactedCount?: number }).redactedCount ?? 0);

      // REV-FIX-A3: beforeSnapshot is the pre-edit original (append-only evidence and may predate
      // read-side redaction). Clean only the derived taste_distill prompt inputs; the proposal /
      // revision ledger (mem_admissions, mem_admission_edits) keeps its original bytes untouched.
      const originalTitle = readCorpusTextSafe(beforeSnapshot?.title ?? res.proposal.title);
      const originalBody = readCorpusTextSafe(beforeSnapshot?.body ?? res.proposal.body);
      const editedTitle = res.proposal.title;
      const editedBody = res.proposal.body;
      const effects: Effect[] = [
        { kind: "invalidate_skills", reason: `evolution_adopted:${params.proposalId}` },
        { kind: "refresh_panel", scope: "evolution" },
      ];

      let tasteTaskId: string | null = null;
      runAuditedControlTx(
        this.storage,
        {
          attr,
          audit: () => ({
            action: res.wasEdited ? "evolution.edit_adopt" : "evolution.adopt",
            targetKind: "admission",
            targetId: params.proposalId,
            reason: `${params.note ?? "human_decision"}${totalRedactedCount > 0 ? `,redactedCount=${String(totalRedactedCount)}` : ""}`,
          }),
          event: () => ({
            type: res.wasEdited ? "evolution.edit_adopted" : "evolution.adopted",
            subject: { kind: "admission", id: params.proposalId },
            payload: {
              publishedEntryId: res.publishedEntryId,
              wasEdited: res.wasEdited,
              signalId: res.signalId,
              distilledCaseId: res.distilledCaseId,
              ...(safeAdmissionNote?.trim() ? { admissionNote: safeAdmissionNote.trim() } : {}),
              ...(tasteTaskId ? { tasteTaskId } : {}),
            },
            refs: [
              { kind: "admission", id: params.proposalId },
              { kind: "memory", id: res.publishedEntryId },
            ],
          }),
          // v2.9: an adopted proposal publishes a memory entry; record its own four-cell
          // `memory.written` allow audit (same trace/event as the adoption audit).
          additionalAudits: () => [
            {
              action: "memory.written",
              targetKind: "memory",
              targetId: res.publishedEntryId,
              reason: `scope=${res.proposal.scopeId} kind=${res.proposal.kind} via=admission:${params.proposalId}${res.wasEdited ? " edited" : ""}${totalRedactedCount > 0 ? `,redactedCount=${String(totalRedactedCount)}` : ""}`,
            },
          ],
        },
        () => {
          if (res.wasEdited) {
            const pref = distillEditPreference(originalBody, editedBody);
            const diffSummary = `已改 ${pref.changedLines} 处，+${pref.addedChars} / -${pref.removedChars} 字`;
            const tasteTask = this.storage.enqueueAiTask({
              kind: "taste_distill",
              scope: res.proposal.scopeId,
              payload: {
                scopeId: res.proposal.scopeId,
                proposalId: params.proposalId,
                originalTitle,
                editedTitle,
                originalBody,
                editedBody,
                diffSummary,
                originalExcerpt: pref.originalExcerpt,
                editedExcerpt: pref.editedExcerpt,
              },
              estimateUnits: 1,
            });
            tasteTaskId = tasteTask.taskId;
            effects.push({
              kind: "schedule_ai_task",
              taskId: tasteTask.taskId,
              taskKind: "taste_distill",
            });
          }
          return true;
        },
      );

      // v2.9 — after a calibration case was distilled (edit_adopt included), maybe auto-enqueue a
      // function_draft task. Invoked after the storage transaction has committed (never inside).
      if (res.distilledCaseId) {
        const auto = this.maybeEnqueueAutoFunctionDraft(res.proposal.scopeId, res.distilledCaseId);
        if (auto) effects.push({ kind: "schedule_ai_task", taskId: auto.taskId, taskKind: "function_draft" });
      }
      return okResult(
        {
          proposal: res.proposal,
          publishedEntryId: res.publishedEntryId,
          wasEdited: res.wasEdited,
          signalId: res.signalId,
          distilledCaseId: res.distilledCaseId,
          tasteTaskId,
          redactedCount: totalRedactedCount,
          ...(totalRedactedCount > 0 ? { notice: "已对采纳内容中检测到的敏感信息进行脱敏处理" } : {}),
        },
        effects,
      );
    } catch (err) {
      return errResult("PROPOSAL_ADOPT_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /** Human Gate ONLY (NOT exposed on `EngineForTools`). */
  rejectEvolutionProposal(params: {
    readonly proposalId: string;
    readonly reason: string;
    readonly actorId: string;
    readonly actorKind?: ActorKind;
    readonly attribution?: Partial<AttributionEnvelope>;
  }): DomainResult<{
    readonly proposal: DecisionProposalView;
    readonly signalId: string;
    readonly distilledCaseId: string | null;
    readonly downgradeLevel: number;
  }> {
    const attr = resolveAttributionEnvelope({
      actorKind: params.actorKind ?? "human",
      actorId: params.actorId,
      recordedBy: "panel:evolution",
      override: params.attribution,
    });
    try {
      const res = this.storage.rejectProposal(params);
      if (!res.ok) return errResult(res.code, res.message);
      runAuditedControlTx(
        this.storage,
        {
          attr,
          audit: () => ({
            action: "evolution.reject",
            targetKind: "admission",
            targetId: params.proposalId,
            decision: "deny",
            reason: params.reason || "human_rejected",
          }),
          event: () => ({
            type: "evolution.rejected",
            subject: { kind: "admission", id: params.proposalId },
            payload: {
              reason: params.reason,
              signalId: res.signalId,
              distilledCaseId: res.distilledCaseId,
              downgradeLevel: res.downgradeLevel,
            },
            refs: [{ kind: "admission", id: params.proposalId }],
          }),
        },
        () => true,
      );
      const rejectEffects: Effect[] = [{ kind: "refresh_panel", scope: "evolution" }];
      if (res.distilledCaseId) {
        const auto = this.maybeEnqueueAutoFunctionDraft(res.proposal.scopeId, res.distilledCaseId);
        if (auto) rejectEffects.push({ kind: "schedule_ai_task", taskId: auto.taskId, taskKind: "function_draft" });
      }
      return okResult(
        {
          proposal: res.proposal,
          signalId: res.signalId,
          distilledCaseId: res.distilledCaseId,
          downgradeLevel: res.downgradeLevel,
        },
        rejectEffects,
      );
    } catch (err) {
      return errResult("PROPOSAL_REJECT_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /** Human Gate ONLY (NOT exposed on `EngineForTools`). */
  snoozeEvolutionProposal(params: {
    readonly proposalId: string;
    readonly reason?: string;
    readonly actorId: string;
    readonly actorKind?: ActorKind;
    readonly attribution?: Partial<AttributionEnvelope>;
  }): DomainResult<{ readonly signalId: string; readonly downgradeLevel: number }> {
    const attr = resolveAttributionEnvelope({
      actorKind: params.actorKind ?? "human",
      actorId: params.actorId,
      recordedBy: "panel:evolution",
      delegationRef: (params.actorKind ?? "human") === "human" ? "human_gate:owner_panel" : null,
      override: params.attribution,
    });
    try {
      const failure: { current: { readonly code: string; readonly message: string } | null } = { current: null };
      // v2.9: snoozing is a human decision too — leave a four-cell `evolution.snooze` audit row.
      const res = runAuditedControlTx(
        this.storage,
        {
          attr,
          audit: () => ({
            action: "evolution.snooze",
            targetKind: "admission",
            targetId: params.proposalId,
            reason: typeof params.reason === "string" && params.reason.trim().length > 0 ? params.reason.trim() : "snoozed",
          }),
        },
        () => {
          const out = this.storage.snoozeProposal(params);
          if (!out.ok) {
            failure.current = { code: out.code, message: out.message };
            return null;
          }
          return { signalId: out.signalId, downgradeLevel: out.downgradeLevel };
        },
      );
      if (!res) return errResult(failure.current!.code, failure.current!.message);
      return okResult(
        { signalId: res.signalId, downgradeLevel: res.downgradeLevel },
        [{ kind: "refresh_panel", scope: "evolution" }],
      );
    } catch (err) {
      return errResult("PROPOSAL_SNOOZE_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * v2.9 — Owner-authorized AI admission judgment (explicit delegation).
   *
   * The human owner's click is the authorization; it is recorded in `mem_admissions.ai_delegation_json`
   * and in the audit chain (`delegation_ref = authorizationId`). The background `admission_judge` AI task
   * later settles this admission through `finalizeAiDelegatedAdmission` with four-slot attribution
   * (actor = worker, on_behalf_of = human:owner, recorded_by = worker:admission-judge, delegation_ref).
   * Never exposed on `EngineForTools`.
   */
  delegateEvolutionProposalToAi(params: {
    readonly proposalId: string;
    readonly actorId: string;
    readonly actorKind?: ActorKind;
    readonly humanApprovalVerified?: boolean;
    readonly attribution?: Partial<AttributionEnvelope>;
  }): DomainResult<{ readonly authorizationId: string; readonly taskId: string; readonly proposal: DecisionProposalView }> {
    const attr = resolveAttributionEnvelope({
      actorKind: params.actorKind ?? "human",
      actorId: params.actorId,
      recordedBy: "panel:evolution",
      override: params.attribution,
    });
    const delegateGate = this.assertHumanGate(
      {
        actorId: attr.actorId,
        actorKind: attr.actorKind,
        humanApprovalVerified:
          attr.actorKind === "human" && params.humanApprovalVerified !== false,
        attribution: attr,
      },
      {
        action: "evolution.ai_delegate",
        targetKind: "admission",
        targetId: params.proposalId,
        denyCode: "HUMAN_GATE_REQUIRED",
        denyMessage: "只有你本人可以授权 AI 代理裁决记忆准入",
        denyReason: `HUMAN_GATE_REQUIRED: 授权 AI 判断必须由你本人显式点击（actorKind=${attr.actorKind}）`,
        recordedBy: attr.recordedBy,
        delegationRef: attr.delegationRef ?? undefined,
        legacyAttributionSlots: true,
        legacyKindOnly: true,
      },
    );
    if (!delegateGate.ok) return delegateGate.result;
    try {
      this.storage.reconcilePendingAiDelegations();
      const proposal = this.storage.getProposal(params.proposalId);
      if (!proposal) return errResult("PROPOSAL_NOT_FOUND", `Proposal not found: ${params.proposalId}`);
      if (proposal.status !== "proposed") {
        return errResult("PROPOSAL_ALREADY_DECIDED", `Proposal is already ${proposal.status}`);
      }
      if (proposal.readyState !== "ready") {
        return errResult("PROPOSAL_NOT_READY", `Proposal is not ready for AI delegation (ready_state=${proposal.readyState})`);
      }
      const existing = proposal.aiDelegation;
      if (existing && existing.status === "pending") {
        const existingTask = this.storage.getAiTask(existing.taskId);
        if (existingTask && (existingTask.status === "queued" || existingTask.status === "running")) {
          return errResult("AI_JUDGING", "AI 正在判断该提案，请稍候（无需重复授权）");
        }
      }
      const authorizationId = nextId("aiDelegation");
      const requestedAt = nowIso();
      const task = this.storage.enqueueAiTask({
        kind: "admission_judge",
        scope: proposal.scopeId,
        payload: {
          proposalId: proposal.proposalId,
          authorizationId,
          scopeId: proposal.scopeId,
          kind: proposal.kind,
          title: proposal.title,
          body: proposal.body,
          tags: proposal.tags ?? [],
          riskTier: proposal.riskTier,
          storyCard: proposal.storyCard,
          preflight: proposal.preflight,
          authorizedBy: attr.actorId,
          authorizedAt: requestedAt,
        },
        estimateUnits: 1,
      });
      const delegation: AiDelegationView = {
        authorizationId,
        status: "pending",
        taskId: task.taskId,
        requestedAt,
        authorizedBy: attr.actorId,
        authorizedByKind: attr.actorKind,
        onBehalfOf: attr.onBehalfOf,
        recordedBy: attr.recordedBy,
      };
      this.storage.setAdmissionAiDelegation(proposal.proposalId, delegation);
      runAuditedControlTx(
        this.storage,
        {
          attr: { ...attr, delegationRef: authorizationId },
          audit: () => ({
            action: "evolution.ai_delegate",
            targetKind: "admission",
            targetId: proposal.proposalId,
            reason: `owner_authorized_ai_admission_judge:${authorizationId}`,
          }),
          event: () => ({
            type: "evolution.ai_delegated",
            subject: { kind: "admission", id: proposal.proposalId },
            payload: { authorizationId, taskId: task.taskId },
            refs: [{ kind: "admission", id: proposal.proposalId }],
          }),
        },
        () => true,
      );
      return okResult(
        { authorizationId, taskId: task.taskId, proposal: this.storage.getProposal(proposal.proposalId)! },
        [
          { kind: "schedule_ai_task", taskId: task.taskId, taskKind: "admission_judge" },
          { kind: "refresh_panel", scope: "evolution" },
        ],
      );
    } catch (err) {
      return errResult("AI_DELEGATION_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * v2.9 — Settle one owner-authorized AI-delegated admission. Called ONLY by the background
   * `admission_judge` AiTaskWorker handler; validates the owner authorization record before applying
   * the verdict, and writes four-slot audit/event attribution (worker actor, on_behalf_of owner,
   * recorded_by worker:admission-judge, delegation_ref = authorizationId). Never exposed on EngineForTools.
   */
  finalizeAiDelegatedAdmission(params: {
    readonly proposalId: string;
    readonly authorizationId: string;
    readonly taskId: string;
    readonly decision: "adopt" | "reject";
    readonly reason: string;
    readonly confidence?: number | null;
    readonly modelUsed?: string | null;
  }): DomainResult<{
    readonly proposal: DecisionProposalView;
    readonly publishedEntryId: string | null;
    readonly wasEdited: boolean;
    readonly decision: "adopt" | "reject";
    readonly tasteTaskId?: string | null;
  }> {
    try {
      this.storage.reconcilePendingAiDelegations();
      const proposal = this.storage.getProposal(params.proposalId);
      if (!proposal) return errResult("PROPOSAL_NOT_FOUND", `Proposal not found: ${params.proposalId}`);
      const delegation = proposal.aiDelegation;
      if (!delegation || delegation.authorizationId !== params.authorizationId || delegation.taskId !== params.taskId || delegation.status !== "pending") {
        return errResult("AI_DELEGATION_INVALID", "AI 授权凭据不匹配或已失效（可能已完成/失败/被重新授权）");
      }
      if (proposal.status !== "proposed") {
        this.storage.setAdmissionAiDelegation(proposal.proposalId, {
          ...delegation,
          status: "failed",
          error: `proposal_${proposal.status}`,
          decidedAt: nowIso(),
        });
        return errResult("PROPOSAL_ALREADY_DECIDED", `Proposal is already ${proposal.status}`);
      }
      if (proposal.readyState !== "ready") {
        this.storage.setAdmissionAiDelegation(proposal.proposalId, {
          ...delegation,
          status: "failed",
          error: `not_ready:${proposal.readyState}`,
          decidedAt: nowIso(),
        });
        return errResult("PROPOSAL_NOT_READY", `Proposal is not ready (ready_state=${proposal.readyState})`);
      }
      const rawOwner = String(delegation.authorizedBy ?? "owner").replace(/^human:/i, "");
      const onBehalfOf = typeof delegation.onBehalfOf === "string" && delegation.onBehalfOf.trim()
        ? delegation.onBehalfOf
        : `human:${rawOwner || "owner"}`;
      const attr = resolveAttributionEnvelope({
        actorKind: "worker",
        actorId: `worker:${params.taskId}`,
        recordedBy: "worker:admission-judge",
        onBehalfOf,
        delegationRef: params.authorizationId,
      });
      const reason = params.reason.trim().slice(0, 500) || "AI 代理裁决";
      const decidedAt = nowIso();
      if (params.decision === "adopt") {
        const res = this.storage.adoptProposal({
          proposalId: params.proposalId,
          actorId: attr.actorId,
          actorKind: "worker",
        });
        if (!res.ok) {
          this.storage.setAdmissionAiDelegation(proposal.proposalId, {
            ...delegation,
            status: "failed",
            error: `${res.code}:${res.message}`.slice(0, 300),
            decidedAt,
          });
          return errResult(res.code, res.message);
        }
        const effects: Effect[] = [
          { kind: "invalidate_skills", reason: `evolution_adopted:${params.proposalId}` },
          { kind: "refresh_panel", scope: "evolution" },
        ];
        runAuditedControlTx(
          this.storage,
          {
            attr,
            audit: () => ({
              action: res.wasEdited ? "evolution.edit_adopt" : "evolution.adopt",
              targetKind: "admission",
              targetId: params.proposalId,
              reason: `ai_delegated:${reason}`,
            }),
            event: () => ({
              type: "evolution.adopted",
              subject: { kind: "admission", id: params.proposalId },
              payload: {
                publishedEntryId: res.publishedEntryId,
                wasEdited: res.wasEdited,
                signalId: res.signalId,
                distilledCaseId: res.distilledCaseId,
                via: "ai_delegated",
                authorizationId: params.authorizationId,
                taskId: params.taskId,
                modelUsed: params.modelUsed ?? null,
                confidence: params.confidence ?? null,
                reason,
              },
              refs: [
                { kind: "admission", id: params.proposalId },
                { kind: "memory", id: res.publishedEntryId },
              ],
            }),
            // v2.9: AI-delegated adoption also leaves a four-cell `memory.written` allow audit.
            additionalAudits: () => [
              {
                action: "memory.written",
                targetKind: "memory",
                targetId: res.publishedEntryId,
                reason: `scope=${proposal.scopeId} kind=${proposal.kind} via=ai_delegated:${params.authorizationId}${res.wasEdited ? " edited" : ""}`,
              },
            ],
          },
          () => true,
        );
        this.storage.setAdmissionAiDelegation(proposal.proposalId, {
          ...delegation,
          status: "done",
          decision: "adopt",
          reason,
          confidence: params.confidence ?? null,
          modelUsed: params.modelUsed ?? null,
          decidedAt,
        });
        if (res.distilledCaseId) {
          const auto = this.maybeEnqueueAutoFunctionDraft(res.proposal.scopeId, res.distilledCaseId);
          if (auto) effects.push({ kind: "schedule_ai_task", taskId: auto.taskId, taskKind: "function_draft" });
        }
        return okResult(
          {
            proposal: this.storage.getProposal(params.proposalId)!,
            publishedEntryId: res.publishedEntryId,
            wasEdited: res.wasEdited,
            decision: "adopt" as const,
          },
          effects,
        );
      }
      const res = this.storage.rejectProposal({
        proposalId: params.proposalId,
        reason: `AI 代理裁决：${reason}`,
        actorId: attr.actorId,
      });
      if (!res.ok) {
        this.storage.setAdmissionAiDelegation(proposal.proposalId, {
          ...delegation,
          status: "failed",
          error: `${res.code}:${res.message}`.slice(0, 300),
          decidedAt,
        });
        return errResult(res.code, res.message);
      }
      runAuditedControlTx(
        this.storage,
        {
          attr,
          audit: () => ({
            action: "evolution.reject",
            targetKind: "admission",
            targetId: params.proposalId,
            decision: "deny",
            reason: `ai_delegated:${reason}`,
          }),
          event: () => ({
            type: "evolution.rejected",
            subject: { kind: "admission", id: params.proposalId },
            payload: {
              reason,
              signalId: res.signalId,
              distilledCaseId: res.distilledCaseId,
              downgradeLevel: res.downgradeLevel,
              via: "ai_delegated",
              authorizationId: params.authorizationId,
              taskId: params.taskId,
              modelUsed: params.modelUsed ?? null,
              confidence: params.confidence ?? null,
            },
            refs: [{ kind: "admission", id: params.proposalId }],
          }),
        },
        () => true,
      );
      this.storage.setAdmissionAiDelegation(proposal.proposalId, {
        ...delegation,
        status: "done",
        decision: "reject",
        reason,
        confidence: params.confidence ?? null,
        modelUsed: params.modelUsed ?? null,
        decidedAt,
      });
      const finalizeRejectEffects: Effect[] = [{ kind: "refresh_panel", scope: "evolution" }];
      if (res.distilledCaseId) {
        const auto = this.maybeEnqueueAutoFunctionDraft(res.proposal.scopeId, res.distilledCaseId);
        if (auto) finalizeRejectEffects.push({ kind: "schedule_ai_task", taskId: auto.taskId, taskKind: "function_draft" });
      }
      return okResult(
        {
          proposal: this.storage.getProposal(params.proposalId)!,
          publishedEntryId: null,
          wasEdited: false,
          decision: "reject" as const,
        },
        finalizeRejectEffects,
      );
    } catch (err) {
      return errResult("AI_DELEGATION_FINALIZE_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  recordConversationCaseTag(
    params: Parameters<StoragePort["recordConversationCaseTag"]>[0] & {
      readonly actorKind?: ActorKind;
      readonly attribution?: Partial<AttributionEnvelope>;
    },
  ): DomainResult<{ readonly signalId: string; readonly distilledCaseId: string }> {
    if (!params.title || params.title.trim().length === 0) {
      return errResult("INVALID_TAG_TITLE", "Case tag title is required");
    }
    const attr = resolveAttributionEnvelope({
      actorKind: params.actorKind ?? "panel",
      actorId: params.actorId,
      recordedBy: "domain:case_tag",
      override: params.attribution,
    });
    try {
      const res = this.storage.recordConversationCaseTag(params);
      this.storage.appendEvent({
        type: "evolution.case_tagged",
        actor: { kind: attr.actorKind, id: attr.actorId },
        subject: { kind: "case", id: res.distilledCaseId },
        payload: { kind: params.kind, scopeId: params.scopeId, title: params.title },
        refs: [{ kind: "case", id: res.distilledCaseId }],
        traceId: nextId("trace"),
      });
      const tagEffects: Effect[] = [
        { kind: "invalidate_skills", reason: `case_tagged:${res.distilledCaseId}` },
        { kind: "refresh_panel", scope: "evolution" },
      ];
      if (res.distilledCaseId) {
        const auto = this.maybeEnqueueAutoFunctionDraft(params.scopeId, res.distilledCaseId);
        if (auto) tagEffects.push({ kind: "schedule_ai_task", taskId: auto.taskId, taskKind: "function_draft" });
      }
      return okResult(res, tagEffects);
    } catch (err) {
      return errResult("CASE_TAG_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * v2.9 — signal-threshold auto-draft trigger. Called AFTER a calibration case was successfully
   * created (adopt / edit_adopt / reject / conversation case tag / AI-delegated admission).
   * Only a confirmed scope -> Function mapping is used (never a guess). Enqueue failure is
   * non-fatal; callers must invoke this OUTSIDE any DB transaction.
   */
  private maybeEnqueueAutoFunctionDraft(
    scopeId: string,
    justCreatedCaseId?: string,
  ): { readonly taskId: string; readonly functionId: string } | null {
    try {
      const cleanScope = typeof scopeId === "string" ? scopeId.trim() : "";
      if (!cleanScope) return null;
      const linked = this.storage.findLinkedFunctionForScope(cleanScope);
      if (!linked) return null;
      const fnId = linked.functionId;
      const detail = this.storage.getFunctionDetail(fnId);
      if (!detail) return null;
      const active = detail.cases
        .filter((c) => c.status === "active")
        .slice()
        .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.caseId < b.caseId ? -1 : 1));
      const scope = `function:${fnId}`;
      const state = this.storage.getFunctionDraftTaskState(scope);
      const lastTaskAt = state.lastTaskAt;
      // Y2 — no previous function_draft task: initialize a per-Function watermark ONCE from the
      // existing active cases excluding the just-created one (max created_at), or epoch when this
      // is the first-ever case. Legacy cases are history, never "new since last draft".
      let baseline: string;
      if (lastTaskAt) {
        baseline = lastTaskAt;
      } else {
        let watermark = this.storage.getFunctionDraftWatermark(fnId);
        if (watermark === null) {
          let maxCreated = "";
          for (const c of active) {
            if (justCreatedCaseId && c.caseId === justCreatedCaseId) continue;
            if (c.createdAt > maxCreated) maxCreated = c.createdAt;
          }
          watermark = maxCreated || "1970-01-01T00:00:00.000Z";
          this.storage.setFunctionDraftWatermark(fnId, watermark);
        }
        baseline = watermark;
      }
      const newCases = active.filter((c) => c.createdAt > baseline);
      const minNewCases = positiveIntEnv("SUPERFISH_AUTO_DRAFT_MIN_NEW_CASES", 3);
      if (newCases.length < minNewCases) return null;
      if (state.activeTask) return null;
      const cooldownMs = positiveIntEnv("SUPERFISH_AUTO_DRAFT_COOLDOWN_MS", 10 * 60_000);
      if (lastTaskAt) {
        const lastMs = Date.parse(lastTaskAt);
        if (Number.isFinite(lastMs) && Date.now() - lastMs < cooldownMs) return null;
      }
      const task = this.storage.enqueueAiTask({
        kind: "function_draft",
        scope,
        payload: {
          subjectKind: "function",
          subjectId: fnId,
          functionId: fnId,
          proposalKind: "improve",
          whyChange: `自动触发：新增 ${newCases.length} 条校准案例（含编辑定稿/拒绝反例/会话标注）`,
          caseIds: newCases.slice(-12).map((c) => c.caseId),
          trigger: "signal_threshold",
          actor: "signal_bus",
        },
        estimateUnits: 2,
      });
      return { taskId: task.taskId, functionId: fnId };
    } catch {
      return null; // non-fatal: never block the human's adopt/reject/tag operation
    }
  }

  enqueueAiTask(params: Parameters<StoragePort["enqueueAiTask"]>[0]): DomainResult<ReturnType<StoragePort["enqueueAiTask"]>> {
    try {
      // P0-11 local wiring guard (PM replays at integration; canonical predicate is
      // isRegisteredAiTaskKind in src/app/ai-task-worker.ts — kept literal here because
      // boundary-check forbids domain -> app imports).
      const registeredKinds: readonly string[] = ["judge", "taste_distill", "admission_judge", "function_draft"];
      if (typeof params.kind !== "string" || !registeredKinds.includes(params.kind)) {
        return errResult("AI_TASK_KIND_UNREGISTERED", `AI_TASK_KIND_UNREGISTERED: ${String(params.kind).slice(0, 120)}`);
      }
      const task = this.storage.enqueueAiTask(params);
      return okResult(task, [{ kind: "schedule_ai_task", taskId: task.taskId, taskKind: task.kind }]);
    } catch (err) {
      return errResult("AI_TASK_ENQUEUE_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  listAiTasks(limit?: number): DomainResult<ReturnType<StoragePort["listAiTasks"]>> {
    try {
      return okResult(this.storage.listAiTasks(limit));
    } catch (err) {
      return errResult("AI_TASK_LIST_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  leaseNextAiTask(
    options?: Parameters<StoragePort["leaseNextAiTask"]>[0],
  ): DomainResult<ReturnType<StoragePort["leaseNextAiTask"]>> {
    try {
      return okResult(this.storage.leaseNextAiTask(options));
    } catch (err) {
      return errResult("AI_TASK_LEASE_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  completeAiTask(taskId: string, actualUnits: number, result: Record<string, unknown>): DomainResult<true> {
    try {
      this.storage.completeAiTask(taskId, actualUnits, result);
      return okResult(true);
    } catch (err) {
      return errResult("AI_TASK_COMPLETE_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  parkAiTask(taskId: string, reasonCode: string, detail: Record<string, unknown>): DomainResult<true> {
    try {
      this.storage.parkAiTask(taskId, reasonCode, detail);
      return okResult(true);
    } catch (err) {
      return errResult("AI_TASK_PARK_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * v2.7 B3 — resume or dismiss a `parked` AI task (`EngineForPanel` ONLY; never on `EngineForTools`).
   *
   * The parking path existed since v2.1 but had no way back: `AiTaskWorker` could only park, and the
   * `resolved_by / resolved_at / resolution` columns plus `sf_ai_pending.resolution` were never
   * written by any code path. Recovery is explicit and human-audited — requeueing a task the worker
   * parked due to exhausted quota is a decision, not a retry loop. `requeue` immediately wakes the
   * worker through the `schedule_ai_task` effect.
   */
  unparkAiTask(
    taskId: string,
    action: "requeue" | "dismiss",
    actorId: string,
    note?: string,
    options?: CallAttributionOptions,
  ): DomainResult<{
    readonly taskId: string;
    readonly status: string;
    readonly resolution: string;
    readonly action: "requeue" | "dismiss";
    readonly resolvedAt: string;
    readonly pendingClosed: number;
    readonly eventId: string;
  }> {
    const cleanId = typeof taskId === "string" ? taskId.trim() : "";
    if (!cleanId) return errResult("INVALID_TASK_ID", "AI 任务 ID 不能为空");
    if (action !== "requeue" && action !== "dismiss") {
      return errResult("INVALID_UNPARK_ACTION", `不支持的任务恢复动作：${String(action)}`);
    }
    const attr = resolveAttributionEnvelope({
      actorKind: options?.actorKind ?? "human",
      actorId,
      recordedBy: "panel:evolution",
      delegationRef: `ai_task:${cleanId}`,
      override: options?.attribution,
    });
    const attrCheck = validateAttributionEnvelope(attr, { requireAllFourSlots: true });
    if (!attrCheck.ok) return errResult("POLICY_DENIED", attrCheck.reason ?? "四格归属留痕校验失败");
    try {
      const failure: { current: { readonly code: string; readonly message: string } | null } = {
        current: null,
      };
      let eventId = "";
      const res = runAuditedControlTx(
        this.storage,
        {
          attr,
          audit: (resolved) => ({
            action: `ai_task.${action}`,
            targetKind: "ai_task",
            targetId: cleanId,
            reason: `${action}: ${note?.trim() || resolved.resolution}`,
          }),
          event: (resolved) => ({
            type: "ai_task.unparked",
            subject: { kind: "ai_task", id: cleanId },
            payload: {
              action,
              resolution: resolved.resolution,
              previousParkReason: null,
              pendingClosed: resolved.pendingClosed,
              note: note ?? "",
            },
            refs: [{ kind: "ai_task", id: cleanId }],
          }),
          additionalAudits: (_resolved, writtenEventId) => {
            if (writtenEventId) eventId = writtenEventId;
            return [];
          },
        },
        () => {
          const resolved = this.storage.resolveParkedAiTask(cleanId, action, attr.actorId, note);
          if (!resolved.ok) {
            failure.current = { code: resolved.code, message: resolved.message };
            return null;
          }
          return resolved;
        },
      );
      if (!res) return errResult(failure.current!.code, failure.current!.message);
      const effects: Effect[] =
        action === "requeue"
          ? [
              { kind: "schedule_ai_task", taskId: cleanId, taskKind: res.task.kind },
              { kind: "refresh_panel", scope: "evolution" },
            ]
          : [{ kind: "refresh_panel", scope: "evolution" }];
      return okResult(
        {
          taskId: cleanId,
          status: res.task.status,
          resolution: res.resolution,
          action,
          resolvedAt: res.resolvedAt,
          pendingClosed: res.pendingClosed,
          eventId,
        },
        effects,
      );
    } catch (err) {
      return errResult("AI_TASK_UNPARK_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /** Human Gate ONLY (NOT exposed on `EngineForTools`): standalone high-risk approval decision. */
  decideHighRiskApproval(params: {
    readonly approvalId: string;
    readonly decision: "approved" | "rejected";
    readonly actorId: string;
    readonly note?: string;
    readonly actorKind?: ActorKind;
    readonly humanApprovalVerified?: boolean;
    readonly attribution?: Partial<AttributionEnvelope>;
  }): DomainResult<{ readonly approvalId: string; readonly decision: "approved" | "rejected" }> {
    const gate = this.assertHumanGate(params, {
      action: params.decision === "approved" ? "approval.high_risk.approve" : "approval.high_risk.reject",
      targetKind: "approval",
      targetId: params.approvalId,
      denyMessage: "高风险审批裁决属于不可代人门，必须由已通过身份校验的你本人显式作出",
      delegationRef: `approval:${params.approvalId}`,
    });
    if (!gate.ok) return gate.result;
    const attr = gate.attr;
    try {
      const ok = runAuditedControlTx(
        this.storage,
        {
          attr,
          audit: () => ({
            action: params.decision === "approved" ? "approval.high_risk.approve" : "approval.high_risk.reject",
            targetKind: "approval",
            targetId: params.approvalId,
            reason: params.note || "high_risk_human_gate",
            decision: params.decision === "approved" ? "allow" : "deny",
          }),
          event: () => ({
            type: "approval.high_risk_decided",
            subject: { kind: "approval", id: params.approvalId },
            payload: {
              approvalId: params.approvalId,
              decision: params.decision,
              note: params.note ?? "",
            },
            refs: [{ kind: "approval", id: params.approvalId }],
          }),
        },
        () => (this.storage.decideHighRiskApproval({ ...params, actorId: attr.actorId }) ? true : null),
      );
      if (!ok) return errResult("APPROVAL_NOT_FOUND", `未找到待处理高风险审批单：${params.approvalId}`);
      return okResult(
        { approvalId: params.approvalId, decision: params.decision },
        [{ kind: "refresh_panel", scope: "evolution" }],
      );
    } catch (err) {
      return errResult("APPROVAL_DECIDE_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  // ── v2.7 C2 (#7) Destructive System Intents ───────────────────────────────

  /**
   * Files a destructive intent. Any subject kind may *request* one; the row always starts
   * `phase = "pending"` and a BOT can never move it further — that is `decideDestructiveIntent`'s
   * human-only job. `evaluatePolicy("system.destructive")` is still consulted so an explicit DENY
   * policy can veto even the request (Layer 2 overrides everything).
   */
  createDestructiveIntent(params: {
    readonly subjectId: string;
    readonly reason: string;
    readonly requestedBy: string;
    readonly actorKind?: ActorKind;
    readonly attribution?: Partial<AttributionEnvelope>;
  }): DomainResult<DestructiveIntentView> {
    const attr = resolveAttributionEnvelope({
      actorKind: params.actorKind ?? "worker",
      actorId: params.requestedBy,
      recordedBy: "domain:destructive_intent",
      override: params.attribution,
    });
    const attrCheck = validateAttributionEnvelope(attr);
    if (!attrCheck.ok) return errResult("POLICY_DENIED", attrCheck.reason ?? "四格归属留痕校验失败");
    try {
      const verdict = this.evaluatePolicy({
        actorKind: attr.actorKind,
        actorId: attr.actorId,
        capability: "system.destructive",
        scopeKind: "memory_scope",
        scopeId: params.subjectId,
        humanApprovalVerified: false,
        reason: params.reason,
        auditAction: "system.destructive.request",
        auditTargetKind: "destructive_intent",
        auditTargetId: params.subjectId,
        attribution: attr,
      });
      if (verdict.ok && !verdict.data.allowed && verdict.data.layer === "L2_explicit_deny") {
        return errResult("POLICY_DENIED", verdict.data.reason);
      }
      const failure: { current: { readonly code: string; readonly message: string } | null } = { current: null };
      const created = runAuditedControlTx(
        this.storage,
        {
          attr,
          audit: (intent) => ({
            action: "destructive.intent.create",
            targetKind: "destructive_intent",
            targetId: intent.intentId,
            reason: `pending proposal only — BOT cannot self-approve (${params.reason || "no reason"})`,
          }),
          event: (intent) => ({
            type: "destructive_intent.created",
            subject: { kind: "destructive_intent", id: intent.intentId },
            payload: {
              action: intent.action,
              subjectKind: intent.subjectKind,
              subjectId: intent.subjectId,
              phase: intent.phase,
            },
            refs: [{ kind: "memory", id: intent.subjectId }],
          }),
        },
        () => {
          const out = this.storage.createDestructiveIntent({
            action: "memory.forget",
            subjectId: params.subjectId,
            reason: params.reason,
            requestedBy: attr.actorId,
          });
          if (!out.ok) {
            failure.current = { code: out.code, message: out.message };
            return null;
          }
          return out.intent;
        },
      );
      if (!created) return errResult(failure.current!.code, failure.current!.message);
      return okResult(created, [{ kind: "refresh_panel", scope: "memory" }]);
    } catch (err) {
      return errResult("DESTRUCTIVE_INTENT_CREATE_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * Human Gate #7 — ONLY the owner may settle a destructive intent. `approve` really performs the
   * forgetting (via the same human-gated `forgetMemory`) before the intent flips to `deleted`; if the
   * forgetting fails the intent is closed as `failed` with the blocking error code, never as approved.
   */
  decideDestructiveIntent(params: {
    readonly intentId: string;
    readonly decision: "approve" | "reject";
    readonly actorId: string;
    readonly note?: string;
    readonly actorKind?: ActorKind;
    readonly humanApprovalVerified?: boolean;
    readonly attribution?: Partial<AttributionEnvelope>;
  }): DomainResult<{ readonly intent: DestructiveIntentView; readonly forgot: boolean }> {
    const cleanId = typeof params.intentId === "string" ? params.intentId.trim() : "";
    if (!cleanId) return errResult("INTENT_NOT_FOUND", "破坏性意向 ID 不能为空");
    const attr = resolveAttributionEnvelope({
      actorKind: params.actorKind ?? "human",
      actorId: params.actorId,
      recordedBy: "panel:human_gate",
      delegationRef: `destructive_intent:${cleanId}`,
      override: params.attribution,
    });
    try {
      // Identity gate FIRST: a BOT must never be able to approve a destructive intent, even when a
      // permissive policy exists. The policy layer below is the second, independent defence.
      const actorGate = this.assertHumanGate(
        {
          actorId: attr.actorId,
          actorKind: attr.actorKind,
          humanApprovalVerified: attr.actorKind === "human",
          attribution: attr,
        },
        {
          action: "destructive.intent.decide",
          targetKind: "destructive_intent",
          targetId: cleanId,
          denyCode: "HUMAN_GATE_REQUIRED",
          denyMessage: "破坏性系统意向只能由你本人裁决，BOT 不得自批",
          denyReason: `HUMAN_GATE_REQUIRED: 破坏性意向只能由你本人裁决（actorKind=${attr.actorKind}）`,
          recordedBy: attr.recordedBy,
          delegationRef: attr.delegationRef ?? undefined,
          legacyAttributionSlots: true,
          legacyKindOnly: true,
        },
      );
      if (!actorGate.ok) return actorGate.result;
      // Four-cell attribution applies to the HUMAN decision that actually executes: no signature,
      // no destruction. (BOT callers were already refused above with HUMAN_GATE_REQUIRED.)
      const attrCheck = validateAttributionEnvelope(attr, { requireAllFourSlots: true });
      if (!attrCheck.ok) return errResult("POLICY_DENIED", attrCheck.reason ?? "四格归属留痕校验失败");
      const verdict = this.evaluatePolicy({
        actorKind: attr.actorKind,
        actorId: attr.actorId,
        capability: "system.destructive",
        scopeKind: "memory_scope",
        scopeId: cleanId,
        humanApprovalVerified:
          params.humanApprovalVerified ?? attr.actorKind === "human",
        reason: params.note,
        auditAction: "system.destructive",
        auditTargetKind: "destructive_intent",
        auditTargetId: cleanId,
        attribution: attr,
      });
      if (!verdict.ok) return errResult("POLICY_EVAL_FAILED", verdict.message);
      if (!verdict.data.allowed) {
        return errResult(
          verdict.data.requiresHumanGate ? "HUMAN_GATE_REQUIRED" : "POLICY_DENIED",
          verdict.data.reason,
        );
      }
      const existing = this.storage.getDestructiveIntent(cleanId);
      if (!existing) return errResult("INTENT_NOT_FOUND", `未找到破坏性意向：${cleanId}`);
      if (existing.phase !== "pending") {
        return errResult("INTENT_NOT_PENDING", `意向 ${cleanId} 已结算（phase=${existing.phase}）`);
      }

      let forgot = false;
      if (params.decision === "approve") {
        const forget = this.forgetMemory(
          existing.subjectId,
          existing.reason || "破坏性意向经人类批准后执行永久遗忘",
          attr.actorId,
          { actorKind: "human", humanApprovalVerified: true, attribution: attr },
        );
        if (!forget.ok) {
          this.storage.decideDestructiveIntent({
            intentId: cleanId,
            decision: "reject",
            actorId: attr.actorId,
            note: params.note,
            errorCode: forget.code,
          });
          return errResult(forget.code, forget.message);
        }
        forgot = true;
      }

      const failure: { current: { readonly code: string; readonly message: string } | null } = {
        current: null,
      };
      const decided = runAuditedControlTx(
        this.storage,
        {
          attr,
          audit: () => ({
            action: "destructive.intent.decide",
            targetKind: "destructive_intent",
            targetId: cleanId,
            decision: params.decision === "approve" ? "allow" : "deny",
            reason: params.note || `destructive_intent_${params.decision}`,
          }),
          event: (out) => ({
            type: "destructive_intent.decided",
            subject: { kind: "destructive_intent", id: cleanId },
            payload: {
              decision: params.decision,
              phase: out.intent.phase,
              subjectId: existing.subjectId,
              forgot,
              note: params.note ?? "",
            },
            refs: [{ kind: "memory", id: existing.subjectId }],
          }),
        },
        () => {
          const out = this.storage.decideDestructiveIntent({
            intentId: cleanId,
            decision: params.decision,
            actorId: attr.actorId,
            note: params.note,
          });
          if (!out.ok) {
            failure.current = { code: out.code, message: out.message };
            return null;
          }
          return out;
        },
      );
      if (!decided) return errResult(failure.current!.code, failure.current!.message);
      return okResult(
        { intent: decided.intent, forgot },
        [{ kind: "refresh_panel", scope: "memory" }],
      );
    } catch (err) {
      return errResult("DESTRUCTIVE_INTENT_DECIDE_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  listDestructiveIntents(filter?: {
    readonly phase?: "pending" | "deleted" | "failed";
    readonly limit?: number;
  }): DomainResult<readonly DestructiveIntentView[]> {
    try {
      return okResult(this.storage.listDestructiveIntents(filter));
    } catch (err) {
      return errResult("DESTRUCTIVE_INTENT_LIST_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  getVaultCategoryVocabulary(limit?: number): DomainResult<readonly VaultCategoryVocabularyItem[]> {
    try {
      return okResult(this.storage.getVaultCategoryVocabulary(limit));
    } catch (err) {
      return errResult("VAULT_VOCABULARY_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  getAnalysisOverview(): DomainResult<AnalysisOverviewView> {
    try {
      const key = this.cacheGenerationScope("all");
      const cached = this.analysisOverviewCache.get(key);
      if (cached) return okResult(cached);
      return okResult(this.analysisOverviewCache.set(key, this.storage.getAnalysisOverview()));
    } catch (err) {
      return errResult("ANALYSIS_OVERVIEW_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /** All unfinished batches (running/queued) — exact table count, not the display window. */
  getActiveAnalysisBatchCount(): DomainResult<number> {
    try {
      return okResult(this.storage.countActiveAnalysisBatches());
    } catch (err) {
      return errResult("ANALYSIS_ACTIVE_COUNT_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  pullNextAnalysisBatch(params: {
    readonly groupKind: AnalysisGroupKind;
    readonly batchSize?: number;
    readonly analystSessionUid?: string | null;
    readonly order?: "newest" | "oldest";
    readonly includeSubagents?: boolean;
    readonly source?: "backend_runner" | "external_bot";
  }): DomainResult<{ readonly batch: AnalysisBatchView; readonly items: ReadonlyArray<Record<string, unknown>> }> {
    try {
      const out = this.storage.pullNextAnalysisBatch(params);
      return okResult(out, [{ kind: "refresh_panel", scope: "evolution" }]);
    } catch (err) {
      // Preserve typed storage refusals (e.g. ANALYSIS_SESSION_NOT_DEDICATED) for callers/tests.
      return errResult(errorCodeOf(err) ?? "ANALYSIS_PULL_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  getAnalysisBatchOwner(batchId: string): DomainResult<{
    readonly batchId: string;
    readonly analystSessionUid: string | null;
    readonly status: string;
  } | null> {
    try {
      return okResult(this.storage.getAnalysisBatchOwner(batchId));
    } catch (err) {
      return errResult("BATCH_OWNER_READ_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  markSessionAnalyst(
    sessionUidOrHostSid: string,
    options?: { readonly host?: string; readonly botId?: string | null },
  ): DomainResult<MarkSessionAnalystPortResult> {
    try {
      const res = this.storage.markSessionAnalyst(sessionUidOrHostSid, options);
      return okResult(res);
    } catch (err) {
      // Preserve typed isolation refusals (ANALYSIS_SESSION_NOT_DEDICATED).
      return errResult(errorCodeOf(err) ?? "MARK_ANALYST_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  reportAnalysisBatch(
    params: Parameters<StoragePort["reportAnalysisBatch"]>[0] & {
      readonly expectedSessionUid?: string | null;
      readonly expectedHostSessionId?: string | null;
    },
  ): DomainResult<{
    readonly batch: AnalysisBatchView;
    readonly classificationsSaved: number;
    readonly triageSaved: number;
    readonly proposalsCreated: number;
  }> {
    try {
      // Batch ownership verification when caller supplies a trusted host session
      const expectedUid = typeof params.expectedSessionUid === "string" ? params.expectedSessionUid.trim() : "";
      const expectedHostSid = typeof params.expectedHostSessionId === "string" ? params.expectedHostSessionId.trim() : "";
      if (expectedUid || expectedHostSid) {
        const ownerInfo = this.storage.getAnalysisBatchOwner(params.batchId);
        if (ownerInfo && ownerInfo.analystSessionUid && ownerInfo.analystSessionUid.trim().length > 0) {
          const registeredOwner = ownerInfo.analystSessionUid.trim();
          const ownerHostSid = this.storage.getHostSessionIdByUid(registeredOwner) ?? "";
          const matches =
            (expectedUid.length > 0 && registeredOwner === expectedUid)
            || (expectedHostSid.length > 0 && (registeredOwner === expectedHostSid || ownerHostSid === expectedHostSid));
          if (!matches) {
            this.storage.appendAudit({
              actorKind: "bot",
              actorId: params.actorId || "unknown",
              action: "analysis.batch.report_owner_mismatch",
              targetKind: "analysis_batch",
              targetId: params.batchId,
              decision: "deny",
              reason: `批次 ${params.batchId} 归属会话 ${registeredOwner}，拒绝越权回写（caller=${expectedUid || expectedHostSid}）`,
              traceId: nextId("trace"),
              onBehalfOf: null,
              recordedBy: "domain:analysis_report",
              delegationRef: expectedHostSid || expectedUid,
            });
            return errResult(
              "BATCH_OWNER_MISMATCH",
              `该分析批次归属于其他分析会话，禁止越权回写结果`,
            );
          }
        }
      }

      const res = this.storage.reportAnalysisBatch(params);
      if (!res.ok) return errResult(res.code, res.message);
      this.storage.appendEvent({
        type: "analysis.batch_reported",
        actor: { kind: "worker", id: params.actorId },
        subject: { kind: "analysis_batch", id: res.batch.batchId },
        payload: {
          groupKind: res.batch.groupKind,
          classificationsSaved: res.classificationsSaved,
          triageSaved: res.triageSaved,
          proposalsCreated: res.proposalsCreated,
        },
        refs: [{ kind: "analysis_batch", id: res.batch.batchId }],
        traceId: nextId("trace"),
      });
      // v2.7 B1: analysis-batch proposals are created deep inside storage, so this is the only place
      // the engine can notice them becoming ready. Without this, the single most common production
      // proposer (`analysis:<batchId>`) would still never deliver a ready card or attention row.
      const effects: Effect[] = [{ kind: "refresh_panel", scope: "evolution" }];
      if (res.proposalsCreated > 0) {
        effects.push(...this.collectReadyProposalEffects(`analysis:${res.batch.batchId}`));
      }
      return okResult(
        {
          batch: res.batch,
          classificationsSaved: res.classificationsSaved,
          triageSaved: res.triageSaved,
          proposalsCreated: res.proposalsCreated,
        },
        effects,
      );
    } catch (err) {
      return errResult("ANALYSIS_REPORT_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  updateAnalysisBatchProgress(
    batchId: string,
    patch: Parameters<StoragePort["updateAnalysisBatchProgress"]>[1],
  ): DomainResult<AnalysisBatchView> {
    try {
      const updated = this.storage.updateAnalysisBatchProgress(batchId, patch);
      if (!updated) return errResult("BATCH_NOT_FOUND", `未找到分析批次：${batchId}`);
      const effects: Effect[] = [{ kind: "refresh_panel", scope: "evolution" }];
      // Progress ticks are where the analysis runner actually creates proposals, so the ready
      // announcement must ride this path too (idempotent via the announced-id set).
      if (Array.isArray(patch.proposals) && patch.proposals.length > 0) {
        effects.push(...this.collectReadyProposalEffects(`analysis:${batchId}`));
      }
      return okResult(updated, effects);
    } catch (err) {
      return errResult("ANALYSIS_PROGRESS_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  failAnalysisBatch(
    batchId: string,
    errorMessage: string,
    processedCount?: number,
    phase: "failed" | "aborted" = "failed",
  ): DomainResult<AnalysisBatchView> {
    try {
      const updated = this.storage.failAnalysisBatch(batchId, errorMessage, processedCount, phase);
      if (!updated) return errResult("BATCH_NOT_FOUND", `未找到分析批次：${batchId}`);
      return okResult(updated, [{ kind: "refresh_panel", scope: "evolution" }]);
    } catch (err) {
      return errResult("ANALYSIS_FAIL_UPDATE_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  reapStaleAnalysisBatches(
    activeBatchIds: ReadonlySet<string>,
    staleMs?: number,
    options?: { readonly onlyBackendRunner?: boolean },
  ): DomainResult<number> {
    try {
      return okResult(this.storage.reapStaleAnalysisBatches(activeBatchIds, staleMs, options));
    } catch (err) {
      return errResult("ANALYSIS_REAP_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  interruptRunningBatchesOnDispose(
    activeBatchIds?: ReadonlySet<string>,
    reason?: string,
  ): DomainResult<number> {
    try {
      return okResult(this.storage.interruptRunningBatchesOnDispose(activeBatchIds, reason));
    } catch (err) {
      return errResult("ANALYSIS_INTERRUPT_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  // ── M5: External Executors, 6-Layer Policies, Budgets, Backups & Flagship Preset

  listExecutors(): DomainResult<readonly ExecutorView[]> {
    try {
      return okResult(this.storage.listExecutors());
    } catch (err) {
      return errResult("EXECUTOR_LIST_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  getExecutor(executorId: string): DomainResult<ExecutorView> {
    try {
      const e = this.storage.getExecutor(executorId);
      if (!e) return errResult("EXECUTOR_NOT_FOUND", `Executor not found: ${executorId}`);
      return okResult(e);
    } catch (err) {
      return errResult("EXECUTOR_GET_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  upsertExecutor(
    input: Parameters<StoragePort["upsertExecutor"]>[0],
    actorId: string,
    options?: CallAttributionOptions,
  ): DomainResult<ExecutorView> {
    if (!input.name || input.name.trim().length === 0) {
      return errResult("INVALID_EXECUTOR_NAME", "Executor name is required");
    }
    const valid = validateExecutorCommand(input.kind, input.command ?? "");
    if (!valid.ok) {
      return errResult("INVALID_EXECUTOR_COMMAND", valid.reason ?? "Invalid executor command");
    }
    const attr = resolveAttributionEnvelope({
      actorKind: options?.actorKind ?? "human",
      actorId,
      recordedBy: "panel:executors",
      override: options?.attribution,
    });
    try {
      const saved = this.storage.runControlTx(() => {
        const ex = this.storage.upsertExecutor(input);
        this.storage.appendEvent({
          type: "executor.upserted",
          actor: { kind: attr.actorKind, id: attr.actorId },
          subject: { kind: "executor", id: ex.executorId },
          payload: { kind: ex.kind, name: ex.name, enabled: ex.enabled, capabilityTier: ex.capabilityTier },
          refs: [{ kind: "executor", id: ex.executorId }],
          traceId: nextId("trace"),
        });
        return ex;
      });
      return okResult(saved, [{ kind: "refresh_panel", scope: "settings" }]);
    } catch (err) {
      return errResult("EXECUTOR_UPSERT_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  recordExecutorProbe(executorId: string, status: ExecutorProbeStatus, detail: string): DomainResult<ExecutorView> {
    try {
      const updated = this.storage.updateExecutorProbe(executorId, status, detail);
      if (!updated) return errResult("EXECUTOR_NOT_FOUND", `Executor not found: ${executorId}`);
      return okResult(updated, [{ kind: "refresh_panel", scope: "settings" }]);
    } catch (err) {
      return errResult("EXECUTOR_PROBE_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  deleteExecutor(
    executorId: string,
    actorId: string,
    options?: CallAttributionOptions,
  ): DomainResult<{ readonly deleted: boolean }> {
    const attr = resolveAttributionEnvelope({
      actorKind: options?.actorKind ?? "human",
      actorId,
      recordedBy: "panel:executors",
      override: options?.attribution,
    });
    try {
      const deleted = this.storage.runControlTx(() => {
        const ok = this.storage.deleteExecutor(executorId);
        if (!ok) return false;
        this.storage.appendAudit({
          actorKind: attr.actorKind,
          actorId: attr.actorId,
          action: "executor.delete",
          targetKind: "executor",
          targetId: executorId,
          decision: "allow",
          reason: "owner_deleted_executor",
          traceId: nextId("trace"),
          onBehalfOf: attr.onBehalfOf,
          recordedBy: attr.recordedBy,
          delegationRef: attr.delegationRef,
        });
        return true;
      });
      if (!deleted) return errResult("EXECUTOR_NOT_FOUND", `Executor not found: ${executorId}`);
      return okResult({ deleted: true }, [{ kind: "refresh_panel", scope: "settings" }]);
    } catch (err) {
      return errResult("EXECUTOR_DELETE_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  listPolicies(): DomainResult<readonly PolicyView[]> {
    try {
      return okResult(this.storage.listPolicies());
    } catch (err) {
      return errResult("POLICY_LIST_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  createPolicy(
    input: Parameters<StoragePort["createPolicy"]>[0] & {
      readonly actorKind?: ActorKind;
      readonly humanApprovalVerified?: boolean;
      readonly attribution?: Partial<AttributionEnvelope>;
    },
  ): DomainResult<PolicyView> {
    if (!input.subjectId.trim() || !input.capability.trim()) {
      return errResult("INVALID_POLICY", "Policy subjectId and capability are required");
    }
    const gate = this.assertHumanGate(
      {
        actorId: input.grantedBy,
        actorKind: input.actorKind ?? "human",
        humanApprovalVerified: input.humanApprovalVerified,
        attribution: input.attribution,
      },
      {
        action: "policy.create",
        targetKind: "policy",
        targetId: `${input.subjectKind}:${input.subjectId.trim()}:${input.capability.trim()}`,
        denyMessage: "策略授权的创建/变更属于人类门禁（policy.manage），禁止 AI 或非人类主体自行授权",
        recordedBy: "panel:policies",
        delegationRef: "human_gate:policy.manage",
      },
    );
    if (!gate.ok) return gate.result;
    const attr = gate.attr;
    const normalizedInput: Parameters<StoragePort["createPolicy"]>[0] = {
      ...input,
      subjectId: input.subjectId.trim(),
      capability: input.capability.trim().toLowerCase(),
      scopeKind: input.scopeKind.trim().toLowerCase() as PolicyView["scopeKind"],
      ...(typeof input.scopeId === "string" ? { scopeId: input.scopeId.trim() || "*" } : {}),
      ...(typeof input.grantedBy === "string" ? { grantedBy: input.grantedBy.trim() } : {}),
    };
    try {
      const created = runAuditedControlTx(
        this.storage,
        {
          attr,
          audit: (pol) => ({
            action: "policy.create",
            targetKind: "policy",
            targetId: pol.policyId,
            reason: pol.reason ?? "owner_policy_grant",
          }),
          event: (pol) => ({
            type: "policy.created",
            subject: { kind: "policy", id: pol.policyId },
            payload: {
              subjectKind: pol.subjectKind,
              subjectId: pol.subjectId,
              capability: pol.capability,
              effect: pol.effect,
            },
            refs: [{ kind: "policy", id: pol.policyId }],
          }),
        },
        () => this.storage.createPolicy(normalizedInput),
      );
      return okResult(created, [{ kind: "refresh_panel", scope: "settings" }]);
    } catch (err) {
      return errResult("POLICY_CREATE_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  revokePolicy(
    policyId: string,
    actorId: string,
    reason?: string,
    options?: CallAttributionOptions,
  ): DomainResult<PolicyView> {
    const gate = this.assertHumanGate(
      {
        actorId,
        actorKind: options?.actorKind ?? "human",
        humanApprovalVerified: options?.humanApprovalVerified,
        attribution: options?.attribution,
      },
      {
        action: "policy.revoke",
        targetKind: "policy",
        targetId: policyId,
        denyMessage: "策略撤销属于人类门禁（policy.manage），禁止 AI 或非人类主体自行撤销授权策略",
        recordedBy: "panel:policies",
        delegationRef: "human_gate:policy.manage",
      },
    );
    if (!gate.ok) return gate.result;
    const attr = gate.attr;
    try {
      const revoked = runAuditedControlTx(
        this.storage,
        {
          attr,
          audit: () => ({
            action: "policy.revoke",
            targetKind: "policy",
            targetId: policyId,
            reason: reason || "owner_policy_revoke",
          }),
        },
        () => this.storage.revokePolicy(policyId, reason),
      );
      if (!revoked) return errResult("POLICY_NOT_FOUND", `Active policy not found: ${policyId}`);
      return okResult(revoked, [{ kind: "refresh_panel", scope: "settings" }]);
    } catch (err) {
      return errResult("POLICY_REVOKE_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  evaluatePolicy(
    input: SixLayerPolicyInput & {
      readonly auditAction?: string;
      readonly auditTargetKind?: string;
      readonly auditTargetId?: string;
      readonly writeAudit?: boolean;
      readonly attribution?: Partial<AttributionEnvelope>;
    },
  ): DomainResult<SixLayerPolicyVerdict> {
    try {
      const policies = this.storage.listPolicies();
      const verdict = evaluateSixLayerPolicy(policies, input);
      if (input.writeAudit !== false) {
        const attr = resolveAttributionEnvelope({
          actorKind: input.actorKind,
          actorId: input.actorId,
          recordedBy: "domain:policy_eval",
          delegationRef: verdict.matchedPolicyId,
          override: input.attribution,
        });
        this.storage.appendAudit({
          actorKind: attr.actorKind,
          actorId: attr.actorId,
          action: input.auditAction ?? input.capability,
          targetKind: input.auditTargetKind ?? input.scopeKind,
          targetId: input.auditTargetId ?? input.scopeId,
          decision: verdict.allowed ? "allow" : "deny",
          reason: `[${verdict.layer}] ${verdict.reason}`,
          traceId: nextId("trace"),
          onBehalfOf: attr.onBehalfOf,
          recordedBy: attr.recordedBy,
          delegationRef: attr.delegationRef ?? verdict.matchedPolicyId,
        });
      }
      return okResult(verdict);
    } catch (err) {
      return errResult("POLICY_EVAL_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /** Records an immutable deny row in `sf_audit` when a tool call attempts BOT/human identity spoofing. */
  recordToolSpoofAudit(params: {
    readonly toolName: string;
    readonly hostSessionId?: string | null;
    readonly actualBotId?: string | null;
    readonly claimedBotId?: string | null;
    readonly delegationRef?: string | null;
    readonly reason: string;
  }): DomainResult<{ readonly auditId: string }> {
    try {
      const actorId =
        params.actualBotId?.trim()
        || (params.hostSessionId ? `session:${params.hostSessionId}` : "")
        || params.claimedBotId?.trim()
        || "unknown";
      const audit = this.storage.appendAudit({
        actorKind: "bot",
        actorId,
        action: `tool.${params.toolName}.actor_spoof`,
        targetKind: "tool",
        targetId: params.toolName,
        decision: "deny",
        reason: params.reason,
        traceId: nextId("trace"),
        onBehalfOf: null,
        recordedBy: `tool:${params.toolName}`,
        delegationRef: params.delegationRef ?? params.hostSessionId ?? null,
      });
      return okResult(audit);
    } catch (err) {
      return errResult("AUDIT_WRITE_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  requestOutboundApproval(params: {
    readonly executorId: string;
    readonly summary: string;
    readonly requestedBy: string;
    /** P0-07: digest of the exact action this approval allows (bound at request time). */
    readonly boundActionDigest?: string | null;
    /** P0-07: ISO expiry of this approval (null = no expiry). */
    readonly expiresAt?: string | null;
  }): DomainResult<{ readonly approvalId: string; readonly status: string }> {
    try {
      return okResult(this.storage.createOutboundApproval(params));
    } catch (err) {
      return errResult("OUTBOUND_APPROVAL_REQUEST_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  approveOutboundRequest(
    approvalId: string,
    actorId: string,
    options?: CallAttributionOptions,
  ): DomainResult<{ readonly approved: boolean }> {
    const gate = this.assertHumanGate(
      {
        actorId,
        actorKind: options?.actorKind ?? "human",
        humanApprovalVerified: options?.humanApprovalVerified,
        attribution: options?.attribution,
      },
      {
        action: "executor.outbound.approve",
        targetKind: "approval",
        targetId: approvalId,
        denyMessage: "外发审批属于 Layer 5 人类门禁，必须由已通过身份校验的你本人显式批准",
        delegationRef: `approval:${approvalId}`,
      },
    );
    if (!gate.ok) return gate.result;
    const attr = gate.attr;
    try {
      const ok = runAuditedControlTx(
        this.storage,
        {
          attr,
          audit: () => ({
            action: "executor.outbound.approve",
            targetKind: "approval",
            targetId: approvalId,
            reason: "layer5_human_gate_approved",
          }),
          event: () => ({
            type: "executor.outbound_approved",
            subject: { kind: "approval", id: approvalId },
            payload: { approvalId },
            refs: [{ kind: "approval", id: approvalId }],
          }),
        },
        () => (this.storage.approveOutboundRequest(approvalId, attr.actorId) ? true : null),
      );
      if (!ok) return errResult("APPROVAL_NOT_FOUND", `Pending outbound approval not found: ${approvalId}`);
      return okResult({ approved: true });
    } catch (err) {
      return errResult("OUTBOUND_APPROVE_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  verifyOutboundApproval(approvalId: string, executorId: string): boolean {
    try {
      return this.storage.isOutboundApprovalVerified(approvalId, executorId);
    } catch {
      return false;
    }
  }

  // ── M5 Attention Queue & Downgrade Lifecycle ─────────────────────────────

  enqueueAttentionNotification(
    input: EnqueueAttentionInput,
  ): DomainResult<EnqueueAttentionResult> {
    if (!input.targetId || input.targetId.trim().length === 0) {
      return errResult("INVALID_ATTENTION_TARGET", "targetId is required");
    }
    try {
      const res = this.storage.enqueueAttention(input);
      return okResult(res, [{ kind: "refresh_panel", scope: "overview" }]);
    } catch (err) {
      return errResult(
        "ATTENTION_ENQUEUE_FAILED",
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  getAttentionItem(attentionId: string): DomainResult<AttentionItemView | null> {
    const cleanId = typeof attentionId === "string" ? attentionId.trim() : "";
    if (!cleanId) {
      return errResult("INVALID_ATTENTION_ID", "attentionId is required");
    }
    try {
      return okResult(this.storage.getAttentionItem(cleanId));
    } catch (err) {
      return errResult(
        "ATTENTION_READ_FAILED",
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  listAttentionItems(
    filter?: ListAttentionFilter,
  ): DomainResult<readonly AttentionItemView[]> {
    try {
      return okResult(this.storage.listAttentionItems(filter));
    } catch (err) {
      return errResult(
        "ATTENTION_LIST_FAILED",
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  markAttentionDelivered(
    attentionId: string,
    patch?: UpdateAttentionStatusPatch,
  ): DomainResult<{ readonly item: AttentionItemView; readonly downgradeLevel: number }> {
    const cleanId = typeof attentionId === "string" ? attentionId.trim() : "";
    if (!cleanId) {
      return errResult("INVALID_ATTENTION_ID", "attentionId is required");
    }
    try {
      const updated = this.storage.updateAttentionStatus(cleanId, "delivered", patch);
      if (!updated) {
        return errResult("ATTENTION_NOT_FOUND", `Attention item not found: ${cleanId}`);
      }
      return okResult(updated, [{ kind: "refresh_panel", scope: "overview" }]);
    } catch (err) {
      return errResult(
        "ATTENTION_UPDATE_FAILED",
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  ackAttentionItem(
    attentionId: string,
    actorId: string,
    options?: CallAttributionOptions,
  ): DomainResult<{ readonly item: AttentionItemView; readonly downgradeLevel: number }> {
    const cleanId = typeof attentionId === "string" ? attentionId.trim() : "";
    if (!cleanId) {
      return errResult("INVALID_ATTENTION_ID", "attentionId is required");
    }
    const attr = resolveAttributionEnvelope({
      actorKind: options?.actorKind ?? "human",
      actorId,
      recordedBy: "panel:attention",
      override: options?.attribution,
    });
    const attrCheck = validateAttributionEnvelope(attr);
    if (!attrCheck.ok) {
      return errResult("INVALID_ATTRIBUTION", attrCheck.reason ?? "四格归属留痕校验失败");
    }
    try {
      const updated = this.storage.runControlTx(() => {
        const res = this.storage.updateAttentionStatus(cleanId, "acked");
        if (!res) return null;
        const traceId = nextId("trace");
        const evt = this.storage.appendEvent({
          type: "attention.acked",
          actor: { kind: attr.actorKind, id: attr.actorId },
          subject: { kind: "attention", id: cleanId },
          payload: { topicKey: res.item.topicKey, downgradeLevel: res.downgradeLevel },
          refs: [{ kind: "attention", id: cleanId }],
          traceId,
        });
        this.storage.appendAudit({
          actorKind: attr.actorKind,
          actorId: attr.actorId,
          action: "attention.ack",
          targetKind: "attention",
          targetId: cleanId,
          decision: "allow",
          reason: "attention_acked_by_owner",
          traceId,
          eventId: evt.eventId,
          onBehalfOf: attr.onBehalfOf,
          recordedBy: attr.recordedBy,
          delegationRef: attr.delegationRef,
        });
        return res;
      });
      if (!updated) {
        return errResult("ATTENTION_NOT_FOUND", `Attention item not found: ${cleanId}`);
      }
      return okResult(updated, [{ kind: "refresh_panel", scope: "overview" }]);
    } catch (err) {
      return errResult(
        "ATTENTION_ACK_FAILED",
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  dismissAttentionItem(
    attentionId: string,
    actorId: string,
    options?: CallAttributionOptions,
  ): DomainResult<{ readonly item: AttentionItemView; readonly downgradeLevel: number }> {
    const cleanId = typeof attentionId === "string" ? attentionId.trim() : "";
    if (!cleanId) {
      return errResult("INVALID_ATTENTION_ID", "attentionId is required");
    }
    const attr = resolveAttributionEnvelope({
      actorKind: options?.actorKind ?? "human",
      actorId,
      recordedBy: "panel:attention",
      override: options?.attribution,
    });
    const attrCheck = validateAttributionEnvelope(attr);
    if (!attrCheck.ok) {
      return errResult("INVALID_ATTRIBUTION", attrCheck.reason ?? "四格归属留痕校验失败");
    }
    try {
      const updated = this.storage.runControlTx(() => {
        const res = this.storage.updateAttentionStatus(cleanId, "dismissed");
        if (!res) return null;
        const traceId = nextId("trace");
        const evt = this.storage.appendEvent({
          type: "attention.dismissed",
          actor: { kind: attr.actorKind, id: attr.actorId },
          subject: { kind: "attention", id: cleanId },
          payload: { topicKey: res.item.topicKey, downgradeLevel: res.downgradeLevel },
          refs: [{ kind: "attention", id: cleanId }],
          traceId,
        });
        this.storage.appendAudit({
          actorKind: attr.actorKind,
          actorId: attr.actorId,
          action: "attention.dismiss",
          targetKind: "attention",
          targetId: cleanId,
          decision: "allow",
          reason: `attention_dismissed_downgrade_level_${res.downgradeLevel}`,
          traceId,
          eventId: evt.eventId,
          onBehalfOf: attr.onBehalfOf,
          recordedBy: attr.recordedBy,
          delegationRef: attr.delegationRef,
        });
        return res;
      });
      if (!updated) {
        return errResult("ATTENTION_NOT_FOUND", `Attention item not found: ${cleanId}`);
      }
      return okResult(updated, [{ kind: "refresh_panel", scope: "overview" }]);
    } catch (err) {
      return errResult(
        "ATTENTION_DISMISS_FAILED",
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  listAudits(limit?: number): DomainResult<readonly AuditRowView[]> {
    try {
      return okResult(this.storage.listAudits(limit));
    } catch (err) {
      return errResult("AUDIT_LIST_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  listBudgets(): DomainResult<readonly AiBudgetView[]> {
    try {
      return okResult(this.storage.listBudgets());
    } catch (err) {
      return errResult("BUDGET_LIST_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  setBudgetLimit(
    scope: string,
    limitUnits: number,
    actorId: string,
    options?: CallAttributionOptions,
  ): DomainResult<AiBudgetView> {
    const attr = resolveAttributionEnvelope({
      actorKind: options?.actorKind ?? "human",
      actorId,
      recordedBy: "panel:settings",
      override: options?.attribution,
    });
    try {
      const updated = this.storage.runControlTx(() => {
        const b = this.storage.setBudgetLimit(scope, limitUnits);
        this.storage.appendAudit({
          actorKind: attr.actorKind,
          actorId: attr.actorId,
          action: "budget.update",
          targetKind: "budget",
          targetId: b.scope,
          decision: "allow",
          reason: `limit_units=${b.limitUnits}`,
          traceId: nextId("trace"),
          onBehalfOf: attr.onBehalfOf,
          recordedBy: attr.recordedBy,
          delegationRef: attr.delegationRef,
        });
        return b;
      });
      return okResult(updated, [{ kind: "refresh_panel", scope: "settings" }]);
    } catch (err) {
      return errResult("BUDGET_UPDATE_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * v2.7 B4 — record one decider routing call.
   *
   * Deliberately does NOT write an `sf_audit` row: this fires on every LLM request (analysis groups
   * call it many times per batch), so auditing each one would bury the governance trail the way an
   * unconditional `upsertSession` audit would. `sf_decider_calls` is its own ledger.
   */
  recordDeciderCall(params: {
    readonly decidedKind: "human" | "decider";
    readonly decidedBy: string;
    readonly deciderId?: string | null;
    readonly targetKind: string;
    readonly targetRef: string;
    readonly decision: string;
    readonly basisRef: string;
    readonly evidence?: Record<string, unknown>;
  }): DomainResult<{ readonly callId: string }> {
    try {
      return okResult(this.storage.recordDeciderCall(params));
    } catch (err) {
      return errResult("DECIDER_CALL_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  listDeciders(): DomainResult<readonly DeciderView[]> {
    try {
      return okResult(this.storage.listDeciders());
    } catch (err) {
      return errResult("DECIDER_LIST_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  upsertDecider(
    input: Parameters<StoragePort["upsertDecider"]>[0],
    actorId: string,
    options?: CallAttributionOptions,
  ): DomainResult<DeciderView> {
    const cleanKind = input.kind.trim();
    if (!cleanKind || !input.targetRef.trim()) {
      return errResult("INVALID_DECIDER", "决策器用途与目标模型不能为空");
    }
    if (!isValidDeciderKind(cleanKind)) {
      return errResult(
        "INVALID_DECIDER_KIND",
        `不支持的决策器用途「${cleanKind}」，仅允许受控枚举：${DECIDER_KINDS.join(" / ")}`,
      );
    }
    const attr = resolveAttributionEnvelope({
      actorKind: options?.actorKind ?? "human",
      actorId,
      recordedBy: "panel:settings",
      override: options?.attribution,
    });
    try {
      const saved = this.storage.runControlTx(() => {
        const dec = this.storage.upsertDecider({ ...input, kind: cleanKind });
        this.storage.appendAudit({
          actorKind: attr.actorKind,
          actorId: attr.actorId,
          action: "decider.upsert",
          targetKind: "decider",
          targetId: dec.deciderId,
          decision: "allow",
          reason: `${dec.kind}:${dec.targetRef}`,
          traceId: nextId("trace"),
          onBehalfOf: attr.onBehalfOf,
          recordedBy: attr.recordedBy,
          delegationRef: attr.delegationRef,
        });
        return dec;
      });
      return okResult(saved, [{ kind: "refresh_panel", scope: "settings" }]);
    } catch (err) {
      return errResult("DECIDER_UPSERT_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * Human Gate ONLY (ONLY exposed on `EngineForPanel`, NEVER on `EngineForTools`).
   *
   * FK-safe decider deletion in ONE control transaction:
   *  - refuses (`DECIDER_IN_USE`) while a `running` AI task still references the decider, because
   *    detaching that FK would violate `sf_ai_tasks`' CHECK constraint and break the in-flight task;
   *  - otherwise detaches every non-running task (history keeps `target_kind` / `target_ref`),
   *    deletes the row, and writes the full four-slot trace (`sf_events` + `sf_audit`).
   */
  deleteDecider(
    deciderId: string,
    actorId: string,
    options?: CallAttributionOptions,
  ): DomainResult<{ readonly deciderId: string; readonly detachedTaskCount: number }> {
    const cleanId = typeof deciderId === "string" ? deciderId.trim() : "";
    if (!cleanId) {
      return errResult("INVALID_DECIDER_ID", "决策器 ID 不能为空");
    }
    const attr = resolveAttributionEnvelope({
      actorKind: options?.actorKind ?? "human",
      actorId,
      recordedBy: "panel:settings",
      override: options?.attribution,
    });
    try {
      const outcome = this.storage.runControlTx(() => {
        const result = this.storage.deleteDecider(cleanId);
        if (!result.ok) return result;
        const traceId = nextId("trace");
        const evt = this.storage.appendEvent({
          type: "decider.deleted",
          actor: { kind: attr.actorKind, id: attr.actorId },
          subject: { kind: "decider", id: cleanId },
          payload: {
            deciderId: cleanId,
            kind: result.deleted.kind,
            tierTag: result.deleted.tierTag,
            targetKind: result.deleted.targetKind,
            targetRef: result.deleted.targetRef,
            detachedTasks: result.detachedTasks,
          },
          refs: [{ kind: "decider", id: cleanId }],
          traceId,
        });
        this.storage.appendAudit({
          actorKind: attr.actorKind,
          actorId: attr.actorId,
          action: "decider.delete",
          targetKind: "decider",
          targetId: cleanId,
          decision: "allow",
          reason: `${result.deleted.kind}:${result.deleted.targetRef} (detachedTasks=${String(result.detachedTasks)})`,
          traceId,
          eventId: evt.eventId,
          onBehalfOf: attr.onBehalfOf,
          recordedBy: attr.recordedBy,
          delegationRef: attr.delegationRef,
        });
        return result;
      });
      if (!outcome.ok) {
        if (outcome.code === "DECIDER_IN_USE") {
          return errResult(
            "DECIDER_IN_USE",
            `决策器仍被 ${String(outcome.runningTasks)} 个运行中的 AI 任务引用，请等待任务结束或先中止任务`,
          );
        }
        return errResult("DECIDER_NOT_FOUND", `决策器不存在：${cleanId}`);
      }
      return okResult(
        { deciderId: cleanId, detachedTaskCount: outcome.detachedTasks },
        [{ kind: "refresh_panel", scope: "settings" }],
      );
    } catch (err) {
      return errResult("DECIDER_DELETE_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  async runBackup(
    actorId: string,
    options?: CallAttributionOptions & RunOnlineBackupPortOptions,
  ): Promise<DomainResult<TieredBackupManifestPortView>> {
    const attr = resolveAttributionEnvelope({
      actorKind: options?.actorKind ?? "human",
      actorId,
      recordedBy: "panel:settings",
      override: options?.attribution,
    });
    try {
      const manifest = await this.storage.runOnlineBackup({
        includeCorpus: options?.includeCorpus,
        corpusDbPath: options?.corpusDbPath,
        corpusVolumesSummary: options?.corpusVolumesSummary,
      });
      this.storage.runControlTx(() => {
        const traceId = nextId("trace");
        const evt = this.storage.appendEvent({
          type: "system.backup.completed",
          actor: { kind: attr.actorKind, id: attr.actorId },
          subject: { kind: "backup", id: manifest.backupId },
          payload: {
            backupId: manifest.backupId,
            fileCount: manifest.files.length,
            includeCorpus: manifest.includeCorpus !== false,
            mode: manifest.mode ?? "full",
            totalBytes: manifest.files.reduce((sum, f) => sum + f.sizeBytes, 0),
          },
          refs: [{ kind: "backup", id: manifest.backupId }],
          traceId,
        });
        this.storage.appendAudit({
          actorKind: attr.actorKind,
          actorId: attr.actorId,
          action: "system.backup",
          targetKind: "backup",
          targetId: manifest.backupId,
          decision: "allow",
          reason: `online sqlite.backup (${manifest.files.length} files, mode=${manifest.mode ?? "full"})`,
          traceId,
          eventId: evt.eventId,
          onBehalfOf: attr.onBehalfOf,
          recordedBy: attr.recordedBy,
          delegationRef: attr.delegationRef,
        });
      });
      return okResult(manifest, [{ kind: "refresh_panel", scope: "settings" }]);
    } catch (err) {
      return errResult("BACKUP_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  listBackups(): DomainResult<readonly TieredBackupManifestPortView[]> {
    try {
      return okResult(this.storage.listBackups());
    } catch (err) {
      return errResult("BACKUP_LIST_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  // ── v2.5 Corpus v3 Governance, Access Audit, Ingest Tokens & Adapters ────

  private readEffectiveTieringConfig(): CorpusTieringConfig {
    try {
      const raw = this.storage.getSetting("corpus_tiering");
      if (!raw) return DEFAULT_CORPUS_TIERING_CONFIG;
      const hotRetentionDays = Number(raw.hotRetentionDays);
      const hotMaxBytes = Number(raw.hotMaxBytes);
      const toolSummaryRetentionDays = Number(raw.toolSummaryRetentionDays);
      return {
        hotRetentionDays:
          Number.isFinite(hotRetentionDays) && hotRetentionDays >= 7 && hotRetentionDays <= 3650
            ? Math.trunc(hotRetentionDays)
            : DEFAULT_CORPUS_TIERING_CONFIG.hotRetentionDays,
        hotMaxBytes:
          Number.isFinite(hotMaxBytes) && hotMaxBytes >= 16 * 1024 * 1024
            ? Math.trunc(hotMaxBytes)
            : DEFAULT_CORPUS_TIERING_CONFIG.hotMaxBytes,
        toolSummaryRetentionDays:
          Number.isFinite(toolSummaryRetentionDays) && toolSummaryRetentionDays >= 1 && toolSummaryRetentionDays <= 3650
            ? Math.trunc(toolSummaryRetentionDays)
            : DEFAULT_CORPUS_TIERING_CONFIG.toolSummaryRetentionDays,
        includeReasoning: raw.includeReasoning === true,
      };
    } catch {
      return DEFAULT_CORPUS_TIERING_CONFIG;
    }
  }

  getCorpusTieringConfig(): DomainResult<CorpusTieringConfig> {
    return okResult(this.readEffectiveTieringConfig());
  }

  /** Owner Gate ONLY (NOT exposed on `EngineForTools`). */
  updateCorpusTieringConfig(
    patch: Partial<CorpusTieringConfig>,
    actorId: string,
    options?: CallAttributionOptions,
  ): DomainResult<CorpusTieringConfig> {
    const cur = this.readEffectiveTieringConfig();
    const next: CorpusTieringConfig = {
      hotRetentionDays:
        patch.hotRetentionDays !== undefined && Number.isFinite(patch.hotRetentionDays)
          ? Math.max(7, Math.min(3650, Math.trunc(patch.hotRetentionDays)))
          : cur.hotRetentionDays,
      hotMaxBytes:
        patch.hotMaxBytes !== undefined && Number.isFinite(patch.hotMaxBytes)
          ? Math.max(16 * 1024 * 1024, Math.trunc(patch.hotMaxBytes))
          : cur.hotMaxBytes,
      toolSummaryRetentionDays:
        patch.toolSummaryRetentionDays !== undefined && Number.isFinite(patch.toolSummaryRetentionDays)
          ? Math.max(1, Math.min(3650, Math.trunc(patch.toolSummaryRetentionDays)))
          : cur.toolSummaryRetentionDays,
      includeReasoning:
        typeof patch.includeReasoning === "boolean" ? patch.includeReasoning : cur.includeReasoning,
    };
    const res = this.updateSettings("corpus_tiering", { ...next }, actorId, options);
    if (!res.ok) return errResult(res.code, res.message);
    return okResult(next, res.effects);
  }

  searchCorpusCascade(params: CorpusCascadeSearchPortParams): DomainResult<CorpusCascadeSearchPortResult> {
    try {
      const res = this.storage.searchCorpusCascade(params);
      return okResult({
        ...res,
        hits: res.hits.map((h) => ({
          ...h,
          text: readCorpusTextSafe(h.text),
          snippet: readCorpusTextSafe(h.snippet),
        })),
      });
    } catch (err) {
      return errResult("CORPUS_SEARCH_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  readCorpusSegmentWithContext(
    segmentId: number,
    volumeId?: string,
    contextRadius?: number,
  ): DomainResult<CorpusSegmentWithContextView> {
    try {
      const detail = this.storage.readCorpusSegmentWithContext(segmentId, volumeId, contextRadius);
      if (!detail) return errResult("CORPUS_SEGMENT_NOT_FOUND", `未找到语料片段：${String(segmentId)}`);
      const scrubDetail = (d: typeof detail.segment) => ({ ...d, text: readCorpusTextSafe(d.text) });
      return okResult({
        ...detail,
        segment: scrubDetail(detail.segment),
        before: detail.before.map(scrubDetail),
        after: detail.after.map(scrubDetail),
      });
    } catch (err) {
      return errResult("CORPUS_READ_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  getCorpusStorageStats(tieringConfig?: CorpusTieringConfig): DomainResult<CorpusStorageStatsView> {
    try {
      const effectiveConfig = tieringConfig ?? this.readEffectiveTieringConfig();
      const cacheKey = engineCacheKey(
        this.cacheGenerationScope("control+corpus"),
        JSON.stringify(effectiveConfig),
      );
      const cached = this.corpusStatsCache.get(cacheKey);
      if (cached) return okResult(cached);
      return okResult(this.corpusStatsCache.set(cacheKey, this.storage.getCorpusStorageStats(effectiveConfig)));
    } catch (err) {
      return errResult("CORPUS_STATS_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  listCorpusVolumes(): DomainResult<readonly CorpusVolumeView[]> {
    try {
      return okResult(this.storage.listCorpusVolumesWithDiskCheck());
    } catch (err) {
      return errResult("CORPUS_VOLUMES_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  checkCorpusFtsIntegrity(
    options?: { readonly quick?: boolean },
  ): DomainResult<CorpusFtsIntegrityView> {
    try {
      return okResult(this.runCorpusFtsIntegrityCheck(options));
    } catch (err) {
      return errResult("CORPUS_FTS_CHECK_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  listCorpusSourceWatermarks(host?: string): DomainResult<readonly CorpusSourceWatermarkPortView[]> {
    try {
      return okResult(this.storage.listCorpusSourceWatermarks(host));
    } catch (err) {
      return errResult("CORPUS_WATERMARKS_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  isCorpusSessionTombstoned(host: string, sessionId: string): boolean {
    try {
      return this.storage.isCorpusSessionTombstoned(host, sessionId);
    } catch {
      return false;
    }
  }

  isAnalystSessionId(sessionIdOrUid: string): boolean {
    try {
      return this.storage.isAnalystSessionId(sessionIdOrUid);
    } catch {
      return false;
    }
  }

  resolveProjectIdByCwd(cwd: string | null | undefined): string | null {
    try {
      return this.storage.resolveProjectIdByCwd(cwd);
    } catch {
      return null;
    }
  }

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
  }): DomainResult<CorpusAccessLogView> {
    try {
      return okResult(this.storage.recordCorpusAccess(input));
    } catch (err) {
      return errResult("CORPUS_ACCESS_LOG_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  listCorpusAccessLogs(
    limit?: number,
    filter?: {
      readonly actorId?: string;
      readonly botId?: string;
      readonly action?: CorpusAccessAction;
    },
  ): DomainResult<readonly CorpusAccessLogView[]> {
    try {
      return okResult(this.storage.listCorpusAccessLogs(limit, filter));
    } catch (err) {
      return errResult("CORPUS_ACCESS_LIST_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /** Owner Gate ONLY (NOT exposed on `EngineForTools`). */
  createIngestToken(
    input: {
      readonly name: string;
      readonly botId?: string | null;
      readonly channelKind: CorpusIngestTokenChannelKind;
      readonly allowedHosts?: readonly string[];
      readonly scopes?: readonly string[];
    },
    actorId: string,
    options?: CallAttributionOptions,
  ): DomainResult<CreatedCorpusIngestToken> {
    if (!input.name || input.name.trim().length === 0) {
      return errResult("INVALID_TOKEN_NAME", "令牌名称不能为空");
    }
    const attr = resolveAttributionEnvelope({
      actorKind: options?.actorKind ?? "human",
      actorId,
      recordedBy: "panel:corpus_tokens",
      override: options?.attribution,
    });
    try {
      const created = this.storage.runControlTx(() => {
        const tok = this.storage.createIngestToken({ ...input, createdBy: attr.actorId });
        const traceId = nextId("trace");
        const evt = this.storage.appendEvent({
          type: "corpus.token.created",
          actor: { kind: attr.actorKind, id: attr.actorId },
          subject: { kind: "ingest_token", id: tok.tokenId },
          payload: { name: tok.name, channelKind: tok.channelKind, tokenPrefix: tok.tokenPrefix },
          refs: [{ kind: "ingest_token", id: tok.tokenId }],
          traceId,
        });
        this.storage.appendAudit({
          actorKind: attr.actorKind,
          actorId: attr.actorId,
          action: "corpus.token.create",
          targetKind: "ingest_token",
          targetId: tok.tokenId,
          decision: "allow",
          reason: `channel=${tok.channelKind}`,
          traceId,
          eventId: evt.eventId,
          onBehalfOf: attr.onBehalfOf,
          recordedBy: attr.recordedBy,
          delegationRef: attr.delegationRef,
        });
        return tok;
      });
      return okResult(created, [{ kind: "refresh_panel", scope: "settings" }]);
    } catch (err) {
      return errResult("TOKEN_CREATE_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /** Owner Gate ONLY (NOT exposed on `EngineForTools`). */
  listIngestTokens(): DomainResult<readonly CorpusIngestTokenView[]> {
    try {
      return okResult(this.storage.listIngestTokens());
    } catch (err) {
      return errResult("TOKEN_LIST_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /** Owner Gate ONLY (NOT exposed on `EngineForTools`). */
  revokeIngestToken(
    tokenId: string,
    actorId: string,
    options?: CallAttributionOptions,
  ): DomainResult<CorpusIngestTokenView> {
    const attr = resolveAttributionEnvelope({
      actorKind: options?.actorKind ?? "human",
      actorId,
      recordedBy: "panel:corpus_tokens",
      override: options?.attribution,
    });
    try {
      const revoked = this.storage.runControlTx(() => {
        const tok = this.storage.revokeIngestToken(tokenId);
        if (!tok) return null;
        this.storage.appendAudit({
          actorKind: attr.actorKind,
          actorId: attr.actorId,
          action: "corpus.token.revoke",
          targetKind: "ingest_token",
          targetId: tokenId,
          decision: "allow",
          reason: "owner_revoked_token",
          traceId: nextId("trace"),
          onBehalfOf: attr.onBehalfOf,
          recordedBy: attr.recordedBy,
          delegationRef: attr.delegationRef,
        });
        return tok;
      });
      if (!revoked) return errResult("TOKEN_NOT_FOUND", `未找到收录令牌：${tokenId}`);
      return okResult(revoked, [{ kind: "refresh_panel", scope: "settings" }]);
    } catch (err) {
      return errResult("TOKEN_REVOKE_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  verifyIngestToken(
    plainToken: string,
    options?: { readonly host?: string; readonly requiredScope?: string },
  ): DomainResult<CorpusIngestTokenView> {
    try {
      const res = this.storage.verifyIngestToken(plainToken, options);
      if (!res.ok) return errResult(res.code, res.message);
      return okResult(res.token);
    } catch (err) {
      return errResult("TOKEN_VERIFY_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  upsertAdapterState(
    input: Parameters<StoragePort["upsertAdapterState"]>[0],
  ): DomainResult<CorpusAdapterStateView> {
    try {
      return okResult(this.storage.upsertAdapterState(input), [{ kind: "refresh_panel", scope: "settings" }]);
    } catch (err) {
      return errResult("ADAPTER_STATE_UPSERT_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  listAdapterStates(): DomainResult<readonly CorpusAdapterStateView[]> {
    try {
      return okResult(this.storage.listAdapterStates());
    } catch (err) {
      return errResult("ADAPTER_STATE_LIST_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  // ── v2.5 Managed Storage Locations, Relocation & Disk Self-Healing ───────

  /** Owner Gate ONLY (NOT exposed on `EngineForTools`). */
  getStorageLocations(): DomainResult<StorageLocationsConfig> {
    try {
      return okResult(this.storage.getStorageLocations());
    } catch (err) {
      return errResult("STORAGE_LOCATIONS_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /** Owner Gate ONLY (NOT exposed on `EngineForTools`). */
  preflightStorageRelocation(
    kind: ManagedStorageKind,
    targetPath: string,
  ): DomainResult<RelocationPreflightResult> {
    try {
      return okResult(this.storage.preflightStorageRelocation(kind, targetPath));
    } catch (err) {
      return errResult("STORAGE_PREFLIGHT_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /** Owner Gate ONLY (NOT exposed on `EngineForTools`). */
  startStorageRelocation(
    params: {
      readonly kind: ManagedStorageKind;
      readonly targetPath: string;
      readonly cleanupSource?: boolean;
      readonly actorId: string;
    },
    options?: CallAttributionOptions,
  ): DomainResult<RelocationJobView> {
    const attr = resolveAttributionEnvelope({
      actorKind: options?.actorKind ?? "human",
      actorId: params.actorId,
      recordedBy: "panel:storage_relocate",
      override: options?.attribution,
    });
    try {
      const res = this.storage.startStorageRelocation({ ...params, actorId: attr.actorId });
      if (!res.ok) return errResult(res.code, res.message, res.issues ? { issues: res.issues } : undefined);
      this.storage.appendAudit({
        actorKind: attr.actorKind,
        actorId: attr.actorId,
        action: `storage.relocate.${params.kind}`,
        targetKind: "storage",
        targetId: res.job.jobId,
        decision: "allow",
        reason: `${res.job.sourcePath} -> ${res.job.targetPath}`,
        traceId: nextId("trace"),
        onBehalfOf: attr.onBehalfOf,
        recordedBy: attr.recordedBy,
        delegationRef: attr.delegationRef,
      });
      return okResult(res.job, [{ kind: "refresh_panel", scope: "settings" }]);
    } catch (err) {
      return errResult("STORAGE_RELOCATE_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /** Owner Gate ONLY (NOT exposed on `EngineForTools`). */
  getStorageRelocationJob(jobId: string): DomainResult<RelocationJobView> {
    try {
      const job = this.storage.getStorageRelocationJob(jobId);
      if (!job) return errResult("RELOCATION_JOB_NOT_FOUND", `未找到存储迁移任务：${jobId}`);
      return okResult(job);
    } catch (err) {
      return errResult("STORAGE_JOB_READ_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /** Owner Gate ONLY (NOT exposed on `EngineForTools`). */
  getActiveStorageRelocationJob(): DomainResult<RelocationJobView | null> {
    try {
      return okResult(this.storage.getActiveStorageRelocationJob());
    } catch (err) {
      return errResult("STORAGE_JOB_READ_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /** Owner Gate ONLY (NOT exposed on `EngineForTools`). */
  listStorageRelocationJobs(limit?: number): DomainResult<readonly RelocationJobView[]> {
    try {
      return okResult(this.storage.listStorageRelocationJobs(limit));
    } catch (err) {
      return errResult("STORAGE_JOBS_LIST_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /** Owner Gate ONLY (NOT exposed on `EngineForTools`). */
  async waitForStorageRelocation(jobId?: string): Promise<DomainResult<RelocationJobView | null>> {
    try {
      return okResult(await this.storage.waitForStorageRelocation(jobId));
    } catch (err) {
      return errResult("STORAGE_WAIT_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * Owner Gate ONLY (NOT exposed on `EngineForTools`).
   *
   * v2.6: the reconcile walks up to 1,000 NTFS `existsSync()` probes (~808 ms on a cold disk) and is
   * invoked on every entry into the memory page. It is now cached for a 60 s soft TTL keyed by
   * `(memoryGen, corpusGen)`: any vault/corpus write, relocation, restore or delete invalidates it
   * instantly, and `{ force: true }` bypasses the TTL entirely (panel "re-check disk" button).
   */
  reconcileManagedStorage(options?: {
    readonly force?: boolean;
  }): DomainResult<StorageReconcileReport> {
    try {
      const key = this.cacheGenerationScope("memory+corpus");
      const nowMs = Date.now();
      const cached = this.reconcileCache.get(key);
      if (
        cached
        && options?.force !== true
        && nowMs - cached.computedAtMs < RECONCILE_SOFT_TTL_MS
      ) {
        return okResult(cached.report);
      }
      const report = this.storage.reconcileManagedStorage(options);
      this.reconcileCache.set(key, { report, computedAtMs: nowMs });
      return okResult(report);
    } catch (err) {
      return errResult("STORAGE_RECONCILE_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /** Owner Gate ONLY (NOT exposed on `EngineForTools`). */
  listMissingVaultDocs(): DomainResult<readonly VaultMissingDocView[]> {
    try {
      return okResult(this.storage.listMissingVaultDocs());
    } catch (err) {
      return errResult("VAULT_MISSING_LIST_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /** Owner Gate ONLY (NOT exposed on `EngineForTools`). */
  restoreMissingVaultDoc(
    docId: string,
    actorId: string,
    options?: CallAttributionOptions,
  ): DomainResult<Extract<ReturnType<StoragePort["restoreMissingVaultDoc"]>, { readonly ok: true }>> {
    const attr = resolveAttributionEnvelope({
      actorKind: options?.actorKind ?? "human",
      actorId,
      recordedBy: "panel:storage_reconcile",
      override: options?.attribution,
    });
    try {
      const res = this.storage.restoreMissingVaultDoc(docId, attr.actorId);
      if (!res.ok) return errResult(res.code, res.message);
      this.storage.appendAudit({
        actorKind: attr.actorKind,
        actorId: attr.actorId,
        action: "vault.doc.restore",
        targetKind: "vault_doc",
        targetId: docId,
        decision: "allow",
        reason: `restored v${String(res.restoredVersion)} -> ${res.relPath}`,
        traceId: nextId("trace"),
        onBehalfOf: attr.onBehalfOf,
        recordedBy: attr.recordedBy,
        delegationRef: attr.delegationRef,
      });
      return okResult(res, [{ kind: "refresh_panel", scope: "memory" }]);
    } catch (err) {
      return errResult("VAULT_RESTORE_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /** Owner Gate ONLY (NOT exposed on `EngineForTools`). */
  confirmDeleteMissingVaultDoc(
    docId: string,
    reason: string,
    actorId: string,
    options?: CallAttributionOptions,
  ): DomainResult<Extract<ReturnType<StoragePort["confirmDeleteMissingVaultDoc"]>, { readonly ok: true }>> {
    const attr = resolveAttributionEnvelope({
      actorKind: options?.actorKind ?? "human",
      actorId,
      recordedBy: "panel:storage_reconcile",
      override: options?.attribution,
    });
    try {
      const res = this.storage.confirmDeleteMissingVaultDoc(docId, reason, attr.actorId);
      if (!res.ok) return errResult(res.code, res.message);
      this.storage.appendAudit({
        actorKind: attr.actorKind,
        actorId: attr.actorId,
        action: "vault.doc.confirm_delete",
        targetKind: "vault_doc",
        targetId: docId,
        decision: "allow",
        reason: res.reason,
        traceId: nextId("trace"),
        onBehalfOf: attr.onBehalfOf,
        recordedBy: attr.recordedBy,
        delegationRef: attr.delegationRef,
      });
      return okResult(res, [{ kind: "refresh_panel", scope: "memory" }]);
    } catch (err) {
      return errResult("VAULT_CONFIRM_DELETE_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /** Owner Gate ONLY (NOT exposed on `EngineForTools`). */
  rebindMissingVaultRoot(
    rootFingerprint: string,
    newRootPath: string,
    actorId: string,
    options?: CallAttributionOptions,
  ): DomainResult<Extract<ReturnType<StoragePort["rebindMissingVaultRoot"]>, { readonly ok: true }>> {
    const attr = resolveAttributionEnvelope({
      actorKind: options?.actorKind ?? "human",
      actorId,
      recordedBy: "panel:storage_reconcile",
      override: options?.attribution,
    });
    try {
      const res = this.storage.rebindMissingVaultRoot(rootFingerprint, newRootPath, attr.actorId);
      if (!res.ok) return errResult(res.code, res.message);
      this.storage.appendAudit({
        actorKind: attr.actorKind,
        actorId: attr.actorId,
        action: "vault.root.rebind",
        targetKind: "vault_root",
        targetId: rootFingerprint,
        decision: "allow",
        reason: `rebound -> ${res.newRootPath}`,
        traceId: nextId("trace"),
        onBehalfOf: attr.onBehalfOf,
        recordedBy: attr.recordedBy,
        delegationRef: attr.delegationRef,
      });
      return okResult(res, [{ kind: "refresh_panel", scope: "settings" }]);
    } catch (err) {
      return errResult("VAULT_REBIND_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * Owner Gate ONLY (NOT exposed on `EngineForTools`). Applies the flagship main-brain preset.
   *
   * v2.9: human gate enforced like `publishFunctionRevision` (verified human + non-tool + non-spoof,
   * four-slot attribution, `function.publish` policy, default delegationRef
   * `human_gate:flagship.preset`). Re-applying the identical live preset is idempotent (no import,
   * no new revision). A new slug / never-live slug lands through `importFunctionPackage(..., false)`
   * + the unified `publishFunctionRevision` gate (first-publish cold start). A live function whose
   * content diverges from the preset is NEVER silently overwritten.
   */
  applyFlagshipPreset(
    actorId: string,
    options?: CallAttributionOptions,
  ): DomainResult<{
    readonly botId: string;
    readonly botName: string;
    readonly functionId: string;
    readonly executorsSeeded: number;
  }> {
    const parsedPkg = parseFunctionPackage(FLAGSHIP_PM_FUNCTION_PACKAGE);
    if (!parsedPkg.ok) {
      return errResult("INVALID_FLAGSHIP_PRESET", parsedPkg.message);
    }
    const pkg = parsedPkg.pkg;
    const attr = resolveAttributionEnvelope({
      actorKind: options?.actorKind ?? "human",
      actorId,
      recordedBy: "panel:flagship_preset",
      delegationRef: "human_gate:flagship.preset",
      override: options?.attribution,
    });
    const humanVerified = options?.humanApprovalVerified ?? (attr.actorKind === "human");
    if (
      attr.actorKind !== "human"
      || humanVerified !== true
      || attr.recordedBy.startsWith("tool:")
      || NON_HUMAN_ACTOR_ID_RE.test(attr.actorId)
    ) {
      this.storage.appendAudit({
        actorKind: attr.actorKind,
        actorId: attr.actorId,
        action: "flagship.preset.apply",
        targetKind: "function",
        targetId: pkg.slug,
        decision: "deny",
        reason: "应用旗舰预设会发布/更新职能，属于不可代人门，禁止 AI 或非人类主体签发",
        traceId: nextId("trace"),
        onBehalfOf: attr.onBehalfOf,
        recordedBy: attr.recordedBy,
        delegationRef: attr.delegationRef,
      });
      return errResult("HUMAN_GATE_REQUIRED", "应用旗舰预设属于不可代人门，必须由已通过身份校验的你本人在面板显式批准");
    }
    const attrCheck = validateAttributionEnvelope(attr, { requireAllFourSlots: true });
    if (!attrCheck.ok) return errResult("POLICY_DENIED", attrCheck.reason ?? "四格归属留痕校验失败");

    try {
      const pubCheck = this.evaluatePolicy({
        actorKind: attr.actorKind,
        actorId: attr.actorId,
        capability: "function.publish",
        scopeKind: "global",
        scopeId: pkg.slug,
        humanApprovalVerified: humanVerified,
        auditAction: "flagship.preset.apply",
        auditTargetKind: "function",
        auditTargetId: pkg.slug,
        attribution: attr,
      });
      if (!pubCheck.ok || !pubCheck.data.allowed) {
        return errResult("POLICY_DENIED", pubCheck.ok ? pubCheck.data.reason : pubCheck.message);
      }

      const out = this.storage.runControlTx(() => {
        // 1. Ensure flagship BOT exists (`超级肥鱼`)
        let flagship = this.storage.getFlagshipBot();
        if (!flagship) {
          const createdBot = this.storage.createBot(
            {
              name: "超级肥鱼",
              scopeKind: "org",
              scopeId: "org",
              promptContent: FLAGSHIP_BOT_PROMPT,
              whenText: FLAGSHIP_BOT_WHEN,
              expectedText: FLAGSHIP_BOT_EXPECTED,
              avoidText: FLAGSHIP_BOT_AVOID,
            },
            attr.actorId,
          );
          this.storage.setFlagshipBot(createdBot.botId);
          flagship = { botId: createdBot.botId, name: createdBot.name };
        } else {
          const detail = this.storage.getBotDetail(flagship.botId);
          if (detail) {
            // Y4 — the flagship BOT itself is idempotent too: only bump a new bot version / write a
            // new prompt doc when the desired content actually differs from the current version
            // (respecting irreversible avoid_frozen by keeping the frozen avoid text).
            const cur = detail.currentVersion;
            const desiredAvoid = detail.avoidFrozen
              ? (cur?.avoidText ?? FLAGSHIP_BOT_AVOID)
              : FLAGSHIP_BOT_AVOID;
            const botContentChanged =
              cur === null
              || cur.promptText !== FLAGSHIP_BOT_PROMPT
              || cur.whenText !== FLAGSHIP_BOT_WHEN
              || cur.expectedText !== FLAGSHIP_BOT_EXPECTED
              || cur.avoidText !== desiredAvoid;
            if (botContentChanged) {
              this.storage.updateBotVersion(
                flagship.botId,
                {
                  promptContent: FLAGSHIP_BOT_PROMPT,
                  whenText: FLAGSHIP_BOT_WHEN,
                  expectedText: FLAGSHIP_BOT_EXPECTED,
                  // Respect irreversible avoid_frozen if already frozen!
                  avoidText: desiredAvoid,
                },
                attr.actorId,
              );
            }
          }
        }

        // 2. `super-agent-pm` — idempotent when identical live content; never bypass the gate.
        const existing = this.storage.getFunctionDetail(pkg.slug);
        let fn: FunctionDetailView;
        if (existing && existing.status === "published") {
          if (!flagshipPresetEquivalent(existing, pkg)) {
            throw codedError(
              "FLAGSHIP_PRESET_FUNCTION_DIVERGED",
              "已发布的 super-agent-pm 与当前旗舰预设正文/步骤/边界不一致，拒绝静默覆盖；请走正常修订流程（新建修订 → 补齐证据 → 人工发布）",
            );
          }
          fn = existing;
        } else {
          const imported = this.storage.importFunctionPackage(pkg, attr.actorId, false);
          const newest = [...(imported.revisions ?? [])].sort((a, b) => Number(b.revision) - Number(a.revision))[0];
          if (!newest) throw codedError("FLAGSHIP_PRESET_FAILED", "旗舰预设导入后未找到草案修订");
          const published = this.storage.publishFunctionRevision(newest.revisionId, attr.actorId, null, {
            requirePrediction: false,
            trustedProposalKind: "improve",
          });
          if (!published.ok) throw codedError(published.code, published.message);
          fn = published.detail;
        }

        // 3. Mount `super-agent-pm` onto flagship BOT idempotently
        this.storage.mountBotFunction(flagship.botId, fn.functionId, "旗舰默认预设（Super Agent PM）", attr.actorId);

        // 4. Seed default Phase 1/2 external executors if not already present
        const existingKinds = new Set(this.storage.listExecutors().map((e) => e.kind));
        let seeded = 0;
        for (const seed of DEFAULT_EXECUTOR_SEEDS) {
          if (!existingKinds.has(seed.kind)) {
            this.storage.upsertExecutor(seed);
            seeded += 1;
          }
        }

        const traceId = nextId("trace");
        const evt = this.storage.appendEvent({
          type: "flagship.preset.applied",
          actor: { kind: attr.actorKind, id: attr.actorId },
          subject: { kind: "bot", id: flagship.botId },
          payload: { functionId: fn.functionId, executorsSeeded: seeded },
          refs: [
            { kind: "bot", id: flagship.botId },
            { kind: "function", id: fn.functionId },
          ],
          traceId,
        });
        this.storage.appendAudit({
          actorKind: attr.actorKind,
          actorId: attr.actorId,
          action: "flagship.preset.apply",
          targetKind: "bot",
          targetId: flagship.botId,
          decision: "allow",
          reason: `functionId=${fn.functionId},executorsSeeded=${seeded}`,
          traceId,
          eventId: evt.eventId,
          onBehalfOf: attr.onBehalfOf,
          recordedBy: attr.recordedBy,
          delegationRef: attr.delegationRef,
        });
        return {
          botId: flagship.botId,
          botName: flagship.name,
          functionId: fn.functionId,
          executorsSeeded: seeded,
        };
      });

      return okResult(out, [
        { kind: "invalidate_skills", reason: "flagship_preset_applied" },
        { kind: "refresh_panel", scope: "overview" },
      ]);
    } catch (err) {
      return errResult(errorCodeOf(err) ?? "FLAGSHIP_PRESET_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * Factory preset for a brand-new, empty data directory (first run only).
   *
   * This is the only path that creates published functions without an interactive owner click:
   * it is the install-time factory preset, recorded under a non-human `plugin` actor
   * (`factory-preset`, never a spoofed human) with its own event + audit. Existing databases
   * are never touched: any existing BOT or function makes this a no-op.
   */
  applyFactoryPresetOnFirstRun(): DomainResult<{
    readonly applied: boolean;
    readonly reason: string;
    readonly bots: number;
    readonly functionsPublished: number;
    readonly functionsDraft: number;
    readonly executorsSeeded: number;
    readonly decidersSeeded: number;
  }> {
    const actorId = "factory-preset";
    const zero = {
      applied: false,
      bots: 0,
      functionsPublished: 0,
      functionsDraft: 0,
      executorsSeeded: 0,
      decidersSeeded: 0,
    };
    try {
      if (this.storage.getSetting("factory_preset_v1") !== null) {
        return okResult({ ...zero, reason: "already_applied" });
      }
      const existingBots = this.storage.listBots();
      const existingFns = this.storage.listFunctions();
      if (existingBots.length > 0 || existingFns.length > 0) {
        return okResult({ ...zero, reason: "non_empty_db" });
      }
      // Old databases can have zero BOTs/functions after cleanup while still holding user content
      // such as projects, memories, archived rows, corpus segments or user settings. Treat any
      // readable non-empty signal as legacy and never seed it; never scan the filesystem. If a
      // probe itself throws, do NOT guess "fresh": return `probe_failed` without seeding and
      // without writing any gate row (legacy protection wins over seeding).
      type RawRowProbeDb = {
        prepare(sql: string): {
          get(...params: unknown[]): unknown;
          all?(...params: unknown[]): unknown[];
        };
      };
      const rawStorage = this.storage as unknown as {
        readonly controlDb?: RawRowProbeDb;
        readonly memoryDb?: RawRowProbeDb;
        readonly corpusDb?: RawRowProbeDb;
      };
      const probeRowExists = (db: RawRowProbeDb | undefined, sql: string): boolean => {
        if (!db || typeof db.prepare !== "function") return false;
        const row = db.prepare(sql).get();
        return row !== undefined && row !== null;
      };
      // Any settings row other than the factory marker or our own rollback-surviving pre-lock
      // gate row is existing user/system state -> not a fresh library. The pre-lock row (only
      // `{ pending: true, initializing: true }`) is ignored so retries after a failed seed still
      // recognize the fresh library.
      const probeSettingsRows = (controlDb: RawRowProbeDb): boolean => {
        const stmt = controlDb.prepare("SELECT key, value_json FROM sf_settings_kv");
        const rows = typeof stmt.all === "function" ? stmt.all() : [];
        for (const rawRow of rows) {
          if (rawRow === null || typeof rawRow !== "object") return true;
          const row = rawRow as { readonly key?: unknown; readonly value_json?: unknown };
          const key = String(row.key ?? "");
          if (key === "factory_preset_v1") continue;
          if (key === FIRST_RUN_GATE_SETTING_KEY) {
            let value: unknown = null;
            try {
              value = JSON.parse(String(row.value_json ?? "null"));
            } catch {
              value = null;
            }
            if (
              value !== null
              && typeof value === "object"
              && !Array.isArray(value)
              && (value as Record<string, unknown>).pending === true
              && (value as Record<string, unknown>).initializing === true
            ) {
              continue;
            }
            return true;
          }
          return true;
        }
        return false;
      };
      const probeExistingContent = (): boolean => {
        const counts = this.storage.getOverviewCounts().counts;
        if (Object.values(counts).some((count) => Number(count) > 0)) return true;
        if (this.storage.listProjects().length > 0) return true;
        if (this.storage.listMemories().length > 0) return true;
        const controlDb = rawStorage.controlDb;
        const memoryDb = rawStorage.memoryDb;
        const corpusDb = rawStorage.corpusDb;
        if (controlDb && typeof controlDb.prepare === "function") {
          if (probeSettingsRows(controlDb)) return true;
          if (probeRowExists(controlDb, "SELECT 1 AS hit FROM sf_sessions LIMIT 1")) return true;
          if (probeRowExists(controlDb, "SELECT 1 AS hit FROM sf_docs LIMIT 1")) return true;
          if (probeRowExists(controlDb, "SELECT 1 AS hit FROM sf_projects LIMIT 1")) return true;
          if (probeRowExists(controlDb, "SELECT 1 AS hit FROM sf_bots LIMIT 1")) return true;
          if (probeRowExists(controlDb, "SELECT 1 AS hit FROM sf_functions LIMIT 1")) return true;
        }
        if (memoryDb && typeof memoryDb.prepare === "function") {
          if (probeRowExists(memoryDb, "SELECT 1 AS hit FROM mem_entries LIMIT 1")) return true;
          if (probeRowExists(memoryDb, "SELECT 1 AS hit FROM mem_admissions LIMIT 1")) return true;
          if (probeRowExists(memoryDb, "SELECT 1 AS hit FROM vault_doc LIMIT 1")) return true;
        }
        if (corpusDb && typeof corpusDb.prepare === "function") {
          if (probeRowExists(corpusDb, "SELECT 1 AS hit FROM corpus_segment LIMIT 1")) return true;
          if (probeRowExists(corpusDb, "SELECT 1 AS hit FROM corpus_session LIMIT 1")) return true;
        }
        return false;
      };
      let existingContent: boolean;
      try {
        existingContent = probeExistingContent();
      } catch {
        return okResult({ ...zero, reason: "probe_failed" });
      }
      if (existingContent) {
        return okResult({ ...zero, reason: "non_empty_db" });
      }

      // Fresh empty library confirmed. Persist a pre-lock gate row OUTSIDE the seed transaction
      // so a seed/gate failure that rolls the transaction back still leaves `pending: true`
      // (background stays closed) until a retry succeeds and the user explicitly releases it.
      // The seed transaction rewrites this same row to the formal `{ pending: true, createdAt }`.
      const prelockAt = nowIso();
      try {
        this.storage.setSetting(
          FIRST_RUN_GATE_SETTING_KEY,
          { pending: true, createdAt: prelockAt, initializing: true },
          actorId,
        );
      } catch {
        // Best effort: the in-transaction formal write may still succeed. If the whole seed then
        // fails too, the boot-time in-memory fail-closed flag keeps background off.
      }
      try {
        const out = this.storage.runControlTx(() => {
        const now = nowIso();
        const traceId = nextId("trace");

        // 1. Flagship BOT 超级肥鱼
        let flagshipId: string;
        let flagshipName: string;
        const existingFlagship = this.storage.getFlagshipBot();
        if (existingFlagship) {
          flagshipId = existingFlagship.botId;
          flagshipName = existingFlagship.name;
        } else {
          const created = this.storage.createBot(
            {
              name: "超级肥鱼",
              scopeKind: "org",
              scopeId: "org:default",
              promptContent: FLAGSHIP_BOT_PROMPT,
              whenText: FLAGSHIP_BOT_WHEN,
              expectedText: FLAGSHIP_BOT_EXPECTED,
              avoidText: FLAGSHIP_BOT_AVOID,
              owner: "owner",
            },
            actorId,
          );
          this.storage.setFlagshipBot(created.botId);
          flagshipId = created.botId;
          flagshipName = created.name;
        }

        // 2. Super Agent PM function (import + publish through the unified gate, cold start)
        const parsedPkg = parseFunctionPackage(FLAGSHIP_PM_FUNCTION_PACKAGE);
        if (!parsedPkg.ok) throw codedError("INVALID_FLAGSHIP_PRESET", parsedPkg.message);
        const pkg = parsedPkg.pkg;
        const existingPm = this.storage.getFunctionDetail(pkg.slug);
        let pmFn: FunctionDetailView;
        if (existingPm && existingPm.status === "published") {
          if (!flagshipPresetEquivalent(existingPm, pkg)) {
            throw codedError("FLAGSHIP_PRESET_FUNCTION_DIVERGED", "已发布的 super-agent-pm 与当前出厂预设不一致");
          }
          pmFn = existingPm;
        } else {
          const imported = this.storage.importFunctionPackage(pkg, actorId, false);
          const newest = [...(imported.revisions ?? [])].sort((a, b) => Number(b.revision) - Number(a.revision))[0];
          if (!newest) throw codedError("FACTORY_PRESET_FAILED", "旗舰预设导入后未找到草案修订");
          const published = this.storage.publishFunctionRevision(newest.revisionId, actorId, null, {
            requirePrediction: false,
            trustedProposalKind: "improve",
          });
          if (!published.ok) throw codedError(published.code, published.message);
          pmFn = published.detail;
        }
        this.storage.mountBotFunction(flagshipId, pmFn.functionId, "旗舰默认预设（Super Agent PM）", actorId);

        // 3. Nine role BOTs + their functions (published ones ship published; the rest keep status)
        let bots = 1;
        let functionsPublished = 1;
        let functionsDraft = 0;
        for (const seed of FACTORY_ROLE_BOTS) {
          const bot = this.storage.createBot(
            {
              name: seed.name,
              roleKey: seed.roleKey,
              scopeKind: "org",
              scopeId: "org:default",
              promptContent: seed.prompt,
              whenText: seed.whenText,
              expectedText: seed.expectedText,
              avoidText: seed.avoidText,
              owner: "owner",
            },
            actorId,
          );
          bots += 1;
          const fnSeed = FACTORY_ROLE_FUNCTIONS.find((f) => f.slug === seed.functionSlug);
          if (!fnSeed) continue;
          const fn = this.storage.createFunction(
            {
              slug: fnSeed.slug,
              name: fnSeed.name,
              summary: fnSeed.summary,
              level: fnSeed.level,
              covers: [...fnSeed.covers],
              doesNotCover: [...fnSeed.doesNotCover],
              body: fnSeed.body,
              steps: [...fnSeed.steps],
              status: fnSeed.status,
              ownerBotId: bot.botId,
            },
            actorId,
          );
          this.storage.mountBotFunction(bot.botId, fn.functionId, "出厂预设岗位职能", actorId);
          if (fnSeed.status === "published") functionsPublished += 1;
          else functionsDraft += 1;
        }

        // 4. Executor seeds (3 CLI enabled + webhook reserved/disabled)
        const existingKinds = new Set(this.storage.listExecutors().map((e) => e.kind));
        let executorsSeeded = 0;
        for (const seed of DEFAULT_EXECUTOR_SEEDS) {
          if (!existingKinds.has(seed.kind)) {
            this.storage.upsertExecutor(seed);
            executorsSeeded += 1;
          }
        }

        // 5. Eight model deciders -> DSH default model
        let decidersSeeded = 0;
        for (const kind of FACTORY_DECIDER_KINDS) {
          this.storage.upsertDecider({
            kind,
            tierTag: "strong",
            targetKind: "model",
            targetRef: FACTORY_DECIDER_TARGET,
            enabled: true,
          });
          decidersSeeded += 1;
        }

        // 6. Global AI budget + explicit preferences
        this.storage.setBudgetLimit("global", FACTORY_GLOBAL_BUDGET_UNITS);
        this.storage.setSetting("default_bot", { botId: flagshipId, name: flagshipName }, actorId);
        this.storage.setSetting("theme_mode", { mode: "auto" }, actorId);
        this.storage.setSetting("evolution_rate_limit", { maxReadyPerScope: 3 }, actorId);

        // 7. Factory marker + event/audit under the non-human `plugin` factory actor
        this.storage.setSetting(
          "factory_preset_v1",
          {
            version: FACTORY_PRESET_VERSION,
            appliedAt: now,
            bots,
            functionsPublished,
            functionsDraft,
            executorsSeeded,
            decidersSeeded,
            budgetUnits: FACTORY_GLOBAL_BUDGET_UNITS,
          },
          actorId,
        );
        const evt = this.storage.appendEvent({
          type: "factory.preset.applied",
          actor: { kind: "plugin", id: actorId },
          subject: { kind: "system", id: "factory-preset:v1" },
          payload: {
            version: FACTORY_PRESET_VERSION,
            bots,
            functionsPublished,
            functionsDraft,
            executorsSeeded,
            decidersSeeded,
            budgetUnits: FACTORY_GLOBAL_BUDGET_UNITS,
          },
          refs: [
            { kind: "system", id: "factory-preset:v1" },
            { kind: "bot", id: flagshipId },
          ],
          traceId,
        });
        this.storage.appendAudit({
          actorKind: "plugin",
          actorId,
          action: "factory.preset.applied",
          targetKind: "system",
          targetId: "factory-preset:v1",
          decision: "allow",
          reason: `version=${FACTORY_PRESET_VERSION};bots=${bots};published=${functionsPublished};draft=${functionsDraft};executors=${executorsSeeded};deciders=${decidersSeeded};budget=${FACTORY_GLOBAL_BUDGET_UNITS}`,
          traceId,
          eventId: evt.eventId,
          onBehalfOf: null,
          recordedBy: "boot:factory-preset",
          delegationRef: "factory:preset-v1",
        });

        // 8. First-run privacy gate: an independent settings row (never merged into the factory
        // marker) that holds background AI / corpus backfill off until the user explicitly starts
        // a task or allows background work. Written in this same transaction so a seed or gate
        // failure cannot leave a factory-success marker behind; a later retry re-seeds and writes
        // the pending gate again.
        this.storage.setSetting(
          FIRST_RUN_GATE_SETTING_KEY,
          { pending: true, createdAt: now },
          actorId,
        );
        return {
          applied: true,
          reason: "applied",
          bots,
          functionsPublished,
          functionsDraft,
          executorsSeeded,
          decidersSeeded,
        };
        });

        return okResult(out, [
          { kind: "invalidate_skills", reason: "factory_preset_applied" },
          { kind: "refresh_panel", scope: "overview" },
        ]);
      } catch (err) {
        // Keep the gate closed even if the pre-lock write itself failed before the transaction:
        // best-effort rewrite of the pre-lock row; boot's in-memory flag covers total write loss.
        try {
          this.storage.setSetting(
            FIRST_RUN_GATE_SETTING_KEY,
            { pending: true, createdAt: prelockAt, initializing: true },
            actorId,
          );
        } catch {
          /* boot in-memory fail-closed flag keeps background guards closed */
        }
        return errResult(
          errorCodeOf(err) ?? "FACTORY_PRESET_FAILED",
          err instanceof Error ? err.message : String(err),
        );
      }
    } catch (err) {
      return errResult(errorCodeOf(err) ?? "FACTORY_PRESET_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * Owner-confirmed, controlled "native 10 partners / 10 functions" full replacement for an
   * EXISTING data directory (`SuperfishEngine.replaceNativePreset`).
   *
   * Deliberately NOT exposed on EngineForTools / EngineForPanel / EngineForWorker and NOT routed by
   * any HTTP handler: the only intended caller is the explicit CLI
   * `scripts/replace-native-preset.mjs --yes` (or an owner-signed integration test). Startup code
   * NEVER calls it — ordinary user libraries are never silently cleared.
   *
   * Human gate: `input.confirmed !== true` returns `NATIVE_PRESET_RESET_CONFIRM_REQUIRED` BEFORE any
   * storage access, so a refused call produces zero writes. `actorId` is the real caller identity
   * (script: a server-side operator id, never a spoofed `human:` prefix).
   *
   * Everything below runs in ONE immediate control-DB transaction (`runControlTx`); any failure
   * rolls the whole replacement back. `memory.sqlite` / `corpus.sqlite`, `sf_sessions`,
   * `sf_room_messages` and every historical FK row are never written or deleted.
   *
   *  1. Flagship partner (`超级肥鱼`) is reused in place (same bot_id) and gets a new persona
   *     version from `FLAGSHIP_BOT_PROMPT/WHEN/EXPECTED/AVOID` (irreversible `avoid_frozen` respected).
   *  2. Nine role partners are matched by `role_key` (earliest non-retired wins, extras retired);
   *     missing roles are created with `scopeKind:'org', scopeId:'org:default'` and get a new
   *     persona version from `FACTORY_ROLE_BOTS`. Every other non-retired agent partner is
   *     soft-retired (`status='retired'` + `retired_at`, row kept for session FKs), its active
   *     memberships deactivated through the formal storage method, and any stream led by it handed
   *     to the project's active PM (or the flagship); a retired PM seat is handed to the flagship.
   *     The same cleanup also sweeps residual active memberships / stream leader references of
   *     BOTs that were ALREADY `status='retired'` before this run (full-library invariant).
   *  3. The ten target functions (`super-agent-pm` + `FACTORY_ROLE_FUNCTIONS`) are replaced with the
   *     new seed body / full steps / covers / doesNotCover / name / summary / level: published ones
   *     become the new live published revision (old live revision superseded), review/draft ones
   *     stay unpublished (never auto-published).
   *  4. Legacy role-seed leftovers (`安全审计` / `发布与金丝雀` / `交付复盘`) are deprecated ONLY
   *     when they also match the legacy seed identity (exact legacy `fn-*` seed slug or the old
   *     ETL `fn-` + last-8-hex-of-`fn_<HEX24>` id pattern); every other non-target function —
   *     including a same-named user-created function — is preserved in the library untouched.
   *     ONLY when the caller explicitly opts in with `removeNonTargetFunctions: true` (default
   *     false, fully backward compatible): every non-target function NOT listed in
   *     `preserveUnmountedFunctionIds` is PHYSICALLY deleted (revisions/steps/cases/ops/relations/
   *     aliases/outcome samples/mount history cascade), and the whitelisted non-target functions
   *     keep their row/revisions/status untouched with ZERO active mounts. The `fn-*` seeds are
   *     deleted physically instead of being marked `deprecated` in this mode.
   *  5. The active mount set converges to exactly the ten (partner → target function) pairs.
   *  6. `default_bot` points at the flagship and `factory_preset_v1` records
   *     `mode: 'native-replacement'` so `applyFactoryPresetOnFirstRun` / later boots never re-seed.
   *
   * A second call with `confirmed: true` converges to the same state (idempotent, `alreadyReplaced`
   * true, no duplicate versions / revisions / mounts / slugs).
   */
  replaceNativePreset(
    input: NativePresetReplacementInput,
    actorId: string,
    options?: CallAttributionOptions,
  ): DomainResult<NativePresetReplacementResult> {
    if (input === null || typeof input !== "object" || input.confirmed !== true) {
      return errResult(
        "NATIVE_PRESET_RESET_CONFIRM_REQUIRED",
        "完全替换原生 10 伙伴/10 职能属于不可代人门动作：必须显式传入 { confirmed: true }，本次调用未产生任何写入",
      );
    }
    const cleanActor = typeof actorId === "string" ? actorId.trim() : "";
    if (!cleanActor) return errResult("ACTOR_REQUIRED", "显式调用者标识不能为空");
    if (/^human:/i.test(cleanActor) && options?.actorKind !== "human") {
      return errResult("INVALID_ATTRIBUTION", "非人类主体不得伪造 human: 前缀身份");
    }
    const attr = resolveAttributionEnvelope({
      actorKind: options?.actorKind ?? "plugin",
      actorId: cleanActor,
      recordedBy: "script:replace-native-preset",
      onBehalfOf: "owner",
      delegationRef: "owner:confirmed-native-preset-replacement",
      override: options?.attribution,
    });
    const attrCheck = validateAttributionEnvelope(attr);
    if (!attrCheck.ok) return errResult("INVALID_ATTRIBUTION", attrCheck.reason ?? "四格归属留痕校验失败");
    const reasonText = typeof input.reason === "string" ? input.reason.trim().slice(0, 500) : "";

    // Explicit remove-mode options (default-off, backward compatible). Every refusal below happens
    // BEFORE any write / storage transaction and produces zero writes.
    if (input.removeNonTargetFunctions !== undefined && typeof input.removeNonTargetFunctions !== "boolean") {
      return errResult("NATIVE_PRESET_INVALID", "removeNonTargetFunctions 必须是布尔值；本次调用未产生任何写入");
    }
    const removeMode = input.removeNonTargetFunctions === true;
    let preserveIds: string[] = [];
    if (input.preserveUnmountedFunctionIds !== undefined) {
      if (!Array.isArray(input.preserveUnmountedFunctionIds)) {
        return errResult("NATIVE_PRESET_INVALID", "preserveUnmountedFunctionIds 必须是职能 ID 字符串数组；本次调用未产生任何写入");
      }
      for (const raw of input.preserveUnmountedFunctionIds) {
        if (typeof raw !== "string" || raw.trim() === "") {
          return errResult("NATIVE_PRESET_INVALID", "preserveUnmountedFunctionIds 只能包含非空职能 ID 字符串；本次调用未产生任何写入");
        }
      }
      preserveIds = [...new Set(input.preserveUnmountedFunctionIds.map((id) => id.trim()))];
    }
    if (preserveIds.length > 0 && !removeMode) {
      return errResult(
        "NATIVE_PRESET_PRESERVE_REQUIRES_REMOVE_FLAG",
        "preserveUnmountedFunctionIds 只能在显式开启 removeNonTargetFunctions: true 时使用；本次调用未产生任何写入",
      );
    }
    if (removeMode && preserveIds.length > 0) {
      // Pre-write existence + target-overlap validation against the current library (read-only).
      let functionsForValidation: readonly FunctionBriefView[];
      try {
        functionsForValidation = this.storage.listFunctions();
      } catch (err) {
        return errResult(
          errorCodeOf(err) ?? "NATIVE_PRESET_REPLACE_FAILED",
          err instanceof Error ? err.message : String(err),
        );
      }
      const byId = new Map(functionsForValidation.map((f) => [f.functionId, f] as const));
      const missing = preserveIds.filter((id) => !byId.has(id));
      if (missing.length > 0) {
        return errResult(
          "NATIVE_PRESET_PRESERVE_ID_NOT_FOUND",
          `保留白名单中的职能不存在：${missing.join(", ")}；本次调用未产生任何写入`,
        );
      }
      const targetSlugsForValidation = new Set<string>(["super-agent-pm", ...FACTORY_ROLE_FUNCTIONS.map((f) => f.slug)]);
      const overlapping = preserveIds.filter((id) => targetSlugsForValidation.has(byId.get(id)!.slug));
      if (overlapping.length > 0) {
        return errResult(
          "NATIVE_PRESET_PRESERVE_OVERLAPS_TARGET",
          `保留白名单不得包含目标职能：${overlapping.join(", ")}；本次调用未产生任何写入`,
        );
      }
    }

    let trackedPersonaWrites: readonly PersonaWriteRecord[] = [];
    let committed = false;
    let cleanupWarning = "";
    try {
      this.storage.beginPersonaWritesTracking();
      try {
        const out = this.storage.runControlTx(() => {
        const now = nowIso();
        const actor = attr.actorId;
        const traceId = nextId("trace");
        const reasonTag = reasonText || "native_preset_replacement";

        // ── 0. Target seeds (always built from the shipped constants, never from caller data) ──
        const pmParsed = parseFunctionPackage(FLAGSHIP_PM_FUNCTION_PACKAGE);
        if (!pmParsed.ok) throw codedError("INVALID_FLAGSHIP_PRESET", pmParsed.message);
        const targetSeeds: NativePresetFunctionSeed[] = [
          {
            slug: pmParsed.pkg.slug,
            name: pmParsed.pkg.name,
            summary: pmParsed.pkg.summary,
            level: pmParsed.pkg.level,
            status: "published",
            covers: [...pmParsed.pkg.covers],
            doesNotCover: [...pmParsed.pkg.doesNotCover],
            body: pmParsed.pkg.body,
            steps: [...pmParsed.pkg.steps],
          },
          ...FACTORY_ROLE_FUNCTIONS.map((f) => ({
            slug: f.slug,
            name: f.name,
            summary: f.summary,
            level: f.level,
            status: f.status,
            covers: [...f.covers],
            doesNotCover: [...f.doesNotCover],
            body: f.body,
            steps: [...f.steps],
          })),
        ];
        const targetSlugSet = new Set(targetSeeds.map((s) => s.slug));
        if (targetSeeds.length !== 10 || targetSlugSet.size !== 10 || targetSeeds[0]!.slug !== "super-agent-pm") {
          throw codedError("NATIVE_PRESET_INVALID", "原生 10 职能种子不完整或 slug 重复");
        }

        // ── 1. Read current state and plan bot identities (no writes yet) ─────────────────────
        const allBotsBefore = this.storage.listBots();
        const settingsBefore = this.storage.getSetting("factory_preset_v1");
        const alreadyMarked =
          settingsBefore !== null && String((settingsBefore as Record<string, unknown>).mode ?? "") === "native-replacement";
        const partnerBots = allBotsBefore.filter((b) => b.kind !== "tool_carrier");
        const livePartners = partnerBots.filter((b) => b.status !== "retired");
        const flagshipBefore =
          partnerBots.find((b) => b.isFlagship && b.status !== "retired")
          ?? livePartners.find((b) => b.name === "超级肥鱼")
          ?? null;
        const rolePlan = FACTORY_ROLE_BOTS.map((seed) => {
          const candidates = livePartners
            .filter((b) => b.roleKey === seed.roleKey && b.botId !== flagshipBefore?.botId)
            .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.botId < b.botId ? -1 : 1));
          return { seed, primary: candidates[0] ?? null };
        });
        const keptBotIds = new Set<string>();
        if (flagshipBefore) keptBotIds.add(flagshipBefore.botId);
        for (const r of rolePlan) if (r.primary) keptBotIds.add(r.primary.botId);
        const retireBots = livePartners.filter((b) => !keptBotIds.has(b.botId));
        const retireSet = new Set(retireBots.map((b) => b.botId));
        // P2-4: also sweep residual active seats/streams of BOTs that were ALREADY retired before
        // this run (defensive full-library invariant; does not re-retire or delete their rows).
        const preexistingRetiredBotIds = partnerBots.filter((b) => b.status === "retired").map((b) => b.botId);
        const retiredCleanupSet = new Set<string>([...retireSet, ...preexistingRetiredBotIds]);

        // ── 2. Ensure the flagship exists and is active / flagship (reuse its bot_id in place) ──
        let flagshipId: string;
        let flagshipCreated = false;
        if (flagshipBefore) {
          flagshipId = flagshipBefore.botId;
          if (flagshipBefore.status !== "active") this.storage.reactivateBot(flagshipId, actor);
          if (!flagshipBefore.isFlagship) this.storage.setFlagshipBot(flagshipId);
        } else {
          const created = this.storage.createBot(
            {
              name: "超级肥鱼",
              scopeKind: "org",
              scopeId: "org:default",
              promptContent: FLAGSHIP_BOT_PROMPT,
              whenText: FLAGSHIP_BOT_WHEN,
              expectedText: FLAGSHIP_BOT_EXPECTED,
              avoidText: FLAGSHIP_BOT_AVOID,
              owner: "owner",
            },
            actor,
          );
          this.storage.setFlagshipBot(created.botId);
          flagshipId = created.botId;
          flagshipCreated = true;
        }

        // ── 3. Retire every non-selected non-retired partner + hand over memberships/streams ──
        const retiredBotIds: string[] = [];
        const pmHandovers: Array<{ projectKey: string; projectId: string; fromBotId: string; toBotId: string }> = [];
        const streamLeaderHandovers: Array<{
          projectKey: string;
          projectId: string;
          streamId: string;
          streamName: string;
          fromBotId: string;
          toBotId: string;
        }> = [];
        let membershipsDeactivated = 0;
        let preexistingRetiredMembershipsDeactivated = 0;
        let preexistingRetiredStreamLeaderHandovers = 0;
        if (retiredCleanupSet.size > 0) {
          const projects = this.storage.listProjects();
          const handoverStreams: Array<{
            projectKey: string;
            projectId: string;
            streamId: string;
            streamName: string;
            fromBotId: string;
          }> = [];
          const pmLost = new Map<string, { projectKey: string; projectId: string; fromBotId: string }>();
          for (const proj of projects) {
            const detail = this.storage.getProjectDetail(proj.key);
            if (!detail) continue;
            for (const st of detail.streams) {
              if (st.leaderBotId && retiredCleanupSet.has(st.leaderBotId)) {
                handoverStreams.push({
                  projectKey: detail.project.key,
                  projectId: detail.project.projectId,
                  streamId: st.streamId,
                  streamName: st.name,
                  fromBotId: st.leaderBotId,
                });
              }
            }
            const activeMemberships = this.storage.listProjectMemberships(detail.project.projectId);
            for (const m of activeMemberships) {
              if (!retiredCleanupSet.has(m.botId)) continue;
              if (m.role === "pm") {
                pmLost.set(detail.project.projectId, {
                  projectKey: detail.project.key,
                  projectId: detail.project.projectId,
                  fromBotId: m.botId,
                });
              }
              this.storage.removeProjectMembership(detail.project.projectId, m.membershipId);
              membershipsDeactivated += 1;
              if (!retireSet.has(m.botId)) preexistingRetiredMembershipsDeactivated += 1;
            }
          }
          // Stream leader handover: project's active PM partner, else the flagship partner.
          for (const hs of handoverStreams) {
            const detail = this.storage.getProjectDetail(hs.projectKey);
            if (!detail) continue;
            const activePm = (detail.memberships ?? []).find((m) => m.role === "pm" && m.status === "active");
            const dest = activePm?.botId ?? flagshipId;
            const updated = this.storage.updateStreamLeader(hs.projectKey, hs.streamId, dest, null);
            if (!updated) throw codedError("STREAM_LEADER_HANDOVER_FAILED", `工作线 ${hs.streamId} 负责人交接失败`);
            streamLeaderHandovers.push({ ...hs, toBotId: dest });
            if (!retireSet.has(hs.fromBotId)) preexistingRetiredStreamLeaderHandovers += 1;
          }
          // A project whose PM seat belonged to a retiring partner is handed to the flagship.
          for (const p of pmLost.values()) {
            const detail = this.storage.getProjectDetail(p.projectKey);
            const activePm = (detail?.memberships ?? []).find((m) => m.role === "pm" && m.status === "active");
            if (!activePm) {
              this.storage.assignProjectRole({
                projectKey: p.projectKey,
                botId: flagshipId,
                role: "pm",
                streamId: null,
                sessionUid: null,
                title: "项目经理",
                assignedBy: actor,
              });
              pmHandovers.push({ ...p, toBotId: flagshipId });
            }
          }
          // Soft-retire AFTER handovers so no stream/roster ever points at a retired partner.
          for (const b of retireBots) {
            const retired = this.storage.retireBot(b.botId, actor, reasonTag);
            if (!retired || retired.status !== "retired") {
              throw codedError("BOT_RETIRE_FAILED", `BOT ${b.botId} 退役失败`);
            }
            retiredBotIds.push(b.botId);
          }
        }

        // ── 4. Upgrade flagship + nine role partners (reuse by role_key; create when missing) ──
        const reusedBotIds: string[] = [];
        const createdBotIds: string[] = [];
        const reactivatedBotIds: string[] = [];
        const renamedBotIds: string[] = [];
        const versionUpdatedBotIds: string[] = [];
        const avoidFrozenBotIds: string[] = [];
        let flagshipAvoidFrozen = false;

        const freeTombstoneRename = (bot: BotDetailView): void => {
          const taken = new Set(
            this.storage
              .listBots()
              .filter((b) => b.scopeKind === bot.scopeKind && b.scopeId === bot.scopeId)
              .map((b) => b.name),
          );
          let candidate = `${bot.name}（已退役·${bot.botId.slice(-6)}）`.slice(0, 80);
          let i = 1;
          while (taken.has(candidate)) {
            candidate = `${bot.name}（已退役·${bot.botId.slice(-6)}-${i}）`.slice(0, 80);
            i += 1;
          }
          this.storage.renameBot(bot.botId, candidate);
        };
        /** A retired row keeps occupying its old name (UNIQUE is not status-filtered); free it by
         *  tombstoning the retired row so a new active partner can own the exact shipped name. */
        const ensureNameAvailable = (name: string, scopeKind: string, scopeId: string, forBotId: string | null): void => {
          const conflicts = this.storage
            .listBots()
            .filter((b) => b.scopeKind === scopeKind && b.scopeId === scopeId && b.name === name && b.botId !== forBotId);
          for (const c of conflicts) {
            if (c.status === "retired") freeTombstoneRename(c);
            else throw codedError("BOT_NAME_CONFLICT", `目标名称「${name}」已被活跃 BOT ${c.botId} 占用`);
          }
        };
        const upgradePersona = (
          botId: string,
          desired: { readonly prompt: string; readonly when: string; readonly expected: string; readonly avoid: string },
          isFlagship: boolean,
        ): void => {
          const detail = this.storage.getBotDetail(botId);
          if (!detail) throw codedError("BOT_NOT_FOUND", `BOT not found: ${botId}`);
          const cur = detail.currentVersion;
          const avoidFrozen = detail.avoidFrozen;
          const desiredAvoid = avoidFrozen ? (cur?.avoidText ?? desired.avoid) : desired.avoid;
          if (avoidFrozen && desiredAvoid !== desired.avoid) {
            if (!avoidFrozenBotIds.includes(botId)) avoidFrozenBotIds.push(botId);
            if (isFlagship) flagshipAvoidFrozen = true;
          }
          const differs =
            cur === null
            || cur.promptText !== desired.prompt
            || cur.whenText !== desired.when
            || cur.expectedText !== desired.expected
            || cur.avoidText !== desiredAvoid;
          if (!differs) return;
          const updated = this.storage.updateBotVersion(
            botId,
            {
              promptContent: desired.prompt,
              whenText: desired.when,
              expectedText: desired.expected,
              avoidText: desiredAvoid,
            },
            actor,
          );
          if (!updated) throw codedError("BOT_VERSION_UPDATE_FAILED", `BOT ${botId} 人设版本写入失败`);
          versionUpdatedBotIds.push(botId);
        };

        {
          const detail = this.storage.getBotDetail(flagshipId);
          if (!detail) throw codedError("BOT_NOT_FOUND", `BOT not found: ${flagshipId}`);
          if (detail.name !== "超级肥鱼") {
            ensureNameAvailable("超级肥鱼", detail.scopeKind, detail.scopeId, flagshipId);
            this.storage.renameBot(flagshipId, "超级肥鱼");
            renamedBotIds.push(flagshipId);
          }
          upgradePersona(
            flagshipId,
            { prompt: FLAGSHIP_BOT_PROMPT, when: FLAGSHIP_BOT_WHEN, expected: FLAGSHIP_BOT_EXPECTED, avoid: FLAGSHIP_BOT_AVOID },
            true,
          );
          if (flagshipCreated) createdBotIds.push(flagshipId);
          else reusedBotIds.push(flagshipId);
        }
        const resolvedRoleBotIds = new Map<string, string>();
        for (const r of rolePlan) {
          const seed = r.seed;
          if (r.primary) {
            const botId = r.primary.botId;
            resolvedRoleBotIds.set(seed.roleKey, botId);
            reusedBotIds.push(botId);
            const detail = this.storage.getBotDetail(botId);
            if (!detail) throw codedError("BOT_NOT_FOUND", `BOT not found: ${botId}`);
            if (detail.status !== "active") {
              const reactivated = this.storage.reactivateBot(botId, actor);
              if (!reactivated || reactivated.status !== "active") {
                throw codedError("BOT_REACTIVATE_FAILED", `BOT ${botId} 恢复激活失败`);
              }
              reactivatedBotIds.push(botId);
            }
            if (detail.name !== seed.name) {
              ensureNameAvailable(seed.name, detail.scopeKind, detail.scopeId, botId);
              this.storage.renameBot(botId, seed.name);
              renamedBotIds.push(botId);
            }
            upgradePersona(
              botId,
              { prompt: seed.prompt, when: seed.whenText, expected: seed.expectedText, avoid: seed.avoidText },
              false,
            );
          } else {
            ensureNameAvailable(seed.name, "org", "org:default", null);
            const created = this.storage.createBot(
              {
                name: seed.name,
                roleKey: seed.roleKey,
                scopeKind: "org",
                scopeId: "org:default",
                promptContent: seed.prompt,
                whenText: seed.whenText,
                expectedText: seed.expectedText,
                avoidText: seed.avoidText,
                owner: "owner",
              },
              actor,
            );
            resolvedRoleBotIds.set(seed.roleKey, created.botId);
            createdBotIds.push(created.botId);
          }
        }

        // ── 5. Replace the ten target functions; classify every non-target function ────────────
        const fnIdBySlug = new Map<string, string>();
        const functionResults: Array<NativePresetReplacementResult["functions"][number]> = [];
        for (const seed of targetSeeds) {
          let ownerBotId: string | null = flagshipId;
          if (seed.slug !== "super-agent-pm") {
            const rb = rolePlan.find((r) => r.seed.functionSlug === seed.slug);
            ownerBotId = rb ? (resolvedRoleBotIds.get(rb.seed.roleKey) ?? null) : null;
          }
          const res = this.storage.replaceFunctionForNativePreset({ ...seed, ownerBotId }, actor);
          fnIdBySlug.set(seed.slug, res.detail.functionId);
          functionResults.push({
            slug: res.detail.slug,
            functionId: res.detail.functionId,
            name: res.detail.name,
            status: res.detail.status,
            action: res.action,
            revisionId: res.revisionId,
            revision: res.detail.revision,
            stepCount: res.detail.steps.length,
          });
        }
        const publishedFunctionSlugs = functionResults.filter((f) => f.status === "published").map((f) => f.slug);
        const unpublishedFunctionSlugs = functionResults.filter((f) => f.status !== "published").map((f) => f.slug);
        // P2-5: legacy role-seed leftovers must match BOTH the legacy seed name AND a seed-origin
        // identity — never a bare name. The three old frozen-DB ETL seeds carry exact legacy slugs
        // (`fn-8b24816e` / `fn-a74778c2` / `fn-aa03b2d4`) or, on other old installs, the ETL-derived
        // `fn-` + last-8-hex-of-old-`fn_<HEX24>`-id slug. A same-named user function is preserved.
        const LEGACY_ROLE_SEED_FUNCTION_NAMES = new Set(["安全审计", "发布与金丝雀", "交付复盘"]);
        const LEGACY_ROLE_SEED_FUNCTION_SLUGS = new Set(["fn-8b24816e", "fn-a74778c2", "fn-aa03b2d4"]);
        const isLegacyRoleSeedFunction = (fn: {
          readonly functionId: string;
          readonly slug: string;
          readonly name: string;
        }): boolean => {
          if (!LEGACY_ROLE_SEED_FUNCTION_NAMES.has(fn.name.trim())) return false;
          if (LEGACY_ROLE_SEED_FUNCTION_SLUGS.has(fn.slug)) return true;
          return /^fn_[0-9A-F]{24}$/.test(fn.functionId)
            && fn.slug === `fn-${fn.functionId.slice(-8).toLowerCase()}`;
        };
        const preservedBusinessFunctions: Array<{ slug: string; name: string; status: FunctionStatus }> = [];
        const deprecatedLegacyFunctions: Array<{ slug: string; name: string; status: FunctionStatus }> = [];
        // Explicit remove mode ONLY: non-target functions split into the preserve whitelist (row
        // untouched, 0 active mounts) and the physical-removal list. Default mode keeps the legacy
        // branch below byte-for-byte unchanged.
        const preserveIdSet = new Set(preserveIds);
        const functionsToRemove: Array<{ functionId: string; slug: string; name: string; status: FunctionStatus }> = [];
        const preservedUnmountedSeen = new Set<string>();
        for (const fn of this.storage.listFunctions()) {
          if (targetSlugSet.has(fn.slug)) continue;
          if (removeMode) {
            if (preserveIdSet.has(fn.functionId)) {
              preservedUnmountedSeen.add(fn.functionId);
              preservedBusinessFunctions.push({ slug: fn.slug, name: fn.name, status: fn.status });
            } else {
              functionsToRemove.push({
                functionId: fn.functionId,
                slug: fn.slug,
                name: fn.name,
                status: fn.status,
              });
            }
            continue;
          }
          if (isLegacyRoleSeedFunction(fn)) {
            let status = fn.status;
            if (status !== "deprecated") {
              const updated = this.storage.setFunctionStatus(
                fn.functionId,
                "deprecated",
                actor,
                `native_preset_replacement_legacy_seed:${reasonTag}`,
              );
              status = updated?.status ?? "deprecated";
            }
            deprecatedLegacyFunctions.push({ slug: fn.slug, name: fn.name, status });
          } else {
            preservedBusinessFunctions.push({ slug: fn.slug, name: fn.name, status: fn.status });
          }
        }
        if (removeMode) {
          const missingPreserved = preserveIds.filter((id) => !preservedUnmountedSeen.has(id));
          if (missingPreserved.length > 0) {
            throw codedError(
              "NATIVE_PRESET_PRESERVE_ID_NOT_FOUND",
              `保留白名单中的职能不存在：${missingPreserved.join(", ")}`,
            );
          }
        }

        // ── 6. Converge active mounts to exactly ten 1:1 (partner → target function) pairs ─────
        const desiredMounts = new Map<string, string>();
        desiredMounts.set(flagshipId, fnIdBySlug.get("super-agent-pm")!);
        for (const r of rolePlan) {
          const botId = resolvedRoleBotIds.get(r.seed.roleKey);
          const fnId = fnIdBySlug.get(r.seed.functionSlug);
          if (!botId || !fnId) {
            throw codedError("NATIVE_PRESET_MOUNT_TARGET_MISSING", `缺少挂载目标：${r.seed.roleKey}`);
          }
          desiredMounts.set(botId, fnId);
        }
        if (desiredMounts.size !== 10) {
          throw codedError("NATIVE_PRESET_INVARIANT_FAILED", `期望 10 对挂载，实际 ${desiredMounts.size}`);
        }
        const activePairsBefore: Array<{ botId: string; functionId: string }> = [];
        for (const b of this.storage.listBots()) {
          for (const m of b.mountedFunctions) activePairsBefore.push({ botId: b.botId, functionId: m.functionId });
        }
        let unmountedMounts = 0;
        const keptActivePairs = new Set<string>();
        for (const pair of activePairsBefore) {
          if (desiredMounts.get(pair.botId) === pair.functionId) {
            keptActivePairs.add(`${pair.botId}::${pair.functionId}`);
            continue;
          }
          if (this.storage.unmountBotFunction(pair.botId, pair.functionId, actor)) unmountedMounts += 1;
        }
        let mountedFunctions = 0;
        for (const [botId, functionId] of desiredMounts) {
          if (keptActivePairs.has(`${botId}::${functionId}`)) continue;
          const mounted = this.storage.mountBotFunctionForNativePreset(
            botId,
            functionId,
            "原生 10 伙伴出厂职能（owner 确认的完全替换）",
            actor,
          );
          if (!mounted) throw codedError("NATIVE_PRESET_MOUNT_FAILED", `挂载失败：${botId} -> ${functionId}`);
          mountedFunctions += 1;
        }

        // ── 6b. Explicit remove mode (default off): physically delete every non-target function
        //        NOT in the preserve whitelist; whitelisted rows stay untouched with 0 mounts ─────
        let preservedUnmountedFunctionIds: string[] = [];
        let removedNonTargetFunctions: Array<{
          functionId: string;
          slug: string;
          name: string;
          status: FunctionStatus;
        }> = [];
        if (removeMode) {
          // Defensive belt-and-braces: step 6 already unmounted every active pair outside the ten
          // target mounts (which covers every preserved/non-target function). If any whitelisted
          // function (or to-be-removed function) still has an active mount, unmount through the
          // same formal storage path before deleting anything — never leave dangling mounts.
          const removeIdSet = new Set(functionsToRemove.map((f) => f.functionId));
          for (const b of this.storage.listBots()) {
            for (const m of b.mountedFunctions) {
              if (!preserveIdSet.has(m.functionId) && !removeIdSet.has(m.functionId)) continue;
              if (this.storage.unmountBotFunction(b.botId, m.functionId, actor)) unmountedMounts += 1;
            }
          }
          const residualActive = this.storage
            .listBots()
            .reduce(
              (n, b) =>
                n + b.mountedFunctions.filter((m) => preserveIdSet.has(m.functionId) || removeIdSet.has(m.functionId)).length,
              0,
            );
          if (residualActive !== 0) {
            throw codedError(
              "NATIVE_PRESET_INVARIANT_FAILED",
              `保留白名单/待移除职能仍存在活跃挂载：${residualActive}`,
            );
          }
          if (functionsToRemove.length > 0) {
            const deleted = this.storage.deleteFunctionsForNativePreset(functionsToRemove.map((f) => f.functionId));
            if (deleted !== functionsToRemove.length) {
              throw codedError(
                "NATIVE_PRESET_INVARIANT_FAILED",
                `非目标职能物理删除数量不符：期望 ${functionsToRemove.length}，实际 ${deleted}`,
              );
            }
          }
          const preservedRemaining = this.storage
            .listFunctions()
            .filter((f) => preserveIdSet.has(f.functionId));
          if (preservedRemaining.length !== preserveIds.length) {
            throw codedError(
              "NATIVE_PRESET_INVARIANT_FAILED",
              `保留白名单职能应完整保留 ${preserveIds.length} 项，实际 ${preservedRemaining.length}`,
            );
          }
          preservedUnmountedFunctionIds = [...preserveIds];
          removedNonTargetFunctions = functionsToRemove;
        }

        // ── 7. Invariant verification + settings / marker / event / audit ──────────────────────
        const botsAfter = this.storage.listBots();
        const activeAgentBots = botsAfter.filter((b) => b.kind === "agent" && b.status === "active");
        const activeMountsAfter = botsAfter.reduce((n, b) => n + b.mountedFunctions.length, 0);
        if (activeAgentBots.length !== 10) {
          throw codedError("NATIVE_PRESET_INVARIANT_FAILED", `替换后活跃伙伴应为 10，实际 ${activeAgentBots.length}`);
        }
        if (activeMountsAfter !== 10) {
          throw codedError("NATIVE_PRESET_INVARIANT_FAILED", `替换后活跃挂载应为 10，实际 ${activeMountsAfter}`);
        }
        for (const [botId, fnId] of desiredMounts) {
          const b = botsAfter.find((x) => x.botId === botId);
          if (!b || b.status !== "active" || b.mountedFunctions.length !== 1 || b.mountedFunctions[0]!.functionId !== fnId) {
            throw codedError("NATIVE_PRESET_INVARIANT_FAILED", `伙伴 ${botId} 未恰好挂载其唯一目标职能 ${fnId}`);
          }
        }
        const functionsPublished = publishedFunctionSlugs.length;
        const functionsUnpublished = unpublishedFunctionSlugs.length;
        if (functionsPublished !== 7 || functionsUnpublished !== 3) {
          throw codedError(
            "NATIVE_PRESET_INVARIANT_FAILED",
            `目标职能发布态应为 7 published + 3 unpublished，实际 ${functionsPublished}/${functionsUnpublished}`,
          );
        }

        const flagshipDetail = this.storage.getBotDetail(flagshipId)!;
        const defaultBotBefore = this.storage.getSetting("default_bot");
        if (!(defaultBotBefore && String(defaultBotBefore.botId ?? "") === flagshipId)) {
          this.storage.setSetting("default_bot", { botId: flagshipId, name: flagshipDetail.name }, actor);
        }
        const changed =
          retiredBotIds.length > 0
          || createdBotIds.length > 0
          || reactivatedBotIds.length > 0
          || renamedBotIds.length > 0
          || versionUpdatedBotIds.length > 0
          || functionResults.some((f) => f.action !== "unchanged")
          || unmountedMounts > 0
          || mountedFunctions > 0
          || membershipsDeactivated > 0
          || preexistingRetiredMembershipsDeactivated > 0
          || preexistingRetiredStreamLeaderHandovers > 0
          || pmHandovers.length > 0
          || streamLeaderHandovers.length > 0
          || removedNonTargetFunctions.length > 0
          || !alreadyMarked;
        const replacedAt =
          alreadyMarked && typeof settingsBefore?.replacedAt === "string" ? settingsBefore.replacedAt : now;
        const marker: Record<string, unknown> = {
          version: FACTORY_PRESET_VERSION,
          appliedAt: typeof settingsBefore?.appliedAt === "string" ? settingsBefore.appliedAt : now,
          replacedAt,
          lastVerifiedAt: now,
          mode: "native-replacement",
          bots: 10,
          activeMounts: 10,
          functionsPublished,
          functionsDraft: functionsUnpublished,
          replacedBy:
            alreadyMarked && typeof settingsBefore?.replacedBy === "string" ? settingsBefore.replacedBy : actor,
          ...(reasonText ? { reason: reasonText } : {}),
        };
        this.storage.setSetting("factory_preset_v1", marker, actor);
        const roleBotIds: Record<string, string> = {};
        for (const r of rolePlan) roleBotIds[r.seed.roleKey] = resolvedRoleBotIds.get(r.seed.roleKey)!;

        const refs: Array<{ kind: string; id: string }> = [
          { kind: "system", id: "factory-preset:native-replacement" },
          { kind: "bot", id: flagshipId },
          ...rolePlan.map((r) => ({ kind: "bot", id: resolvedRoleBotIds.get(r.seed.roleKey)! })),
          ...targetSeeds.map((s) => ({ kind: "function", id: fnIdBySlug.get(s.slug)! })),
        ];
        const evt = this.storage.appendEvent({
          type: "native_preset.replaced",
          actor: { kind: attr.actorKind, id: attr.actorId },
          subject: { kind: "system", id: "factory-preset:native-replacement" },
          payload: {
            mode: "native-replacement",
            alreadyReplaced: !changed,
            changed,
            bots: 10,
            activeMounts: 10,
            functionsPublished,
            functionsUnpublished,
            flagshipBotId: flagshipId,
            roleBotIds,
            reusedBotIds: [...reusedBotIds],
            createdBotIds: [...createdBotIds],
            retiredBotIds: [...retiredBotIds],
            preexistingRetiredBotIds: [...preexistingRetiredBotIds],
            preexistingRetiredMembershipsDeactivated,
            preexistingRetiredStreamLeaderHandovers,
            versionUpdatedBotIds: [...versionUpdatedBotIds],
            unmountedMounts,
            mountedFunctions,
            membershipsDeactivated,
            streamLeaderHandovers: streamLeaderHandovers.map((h) => ({
              streamId: h.streamId,
              fromBotId: h.fromBotId,
              toBotId: h.toBotId,
            })),
            pmHandovers: pmHandovers.map((h) => ({
              projectKey: h.projectKey,
              fromBotId: h.fromBotId,
              toBotId: h.toBotId,
            })),
            functions: functionResults.map((f) => ({
              slug: f.slug,
              action: f.action,
              status: f.status,
              revisionId: f.revisionId,
            })),
            preservedBusinessFunctionSlugs: preservedBusinessFunctions.map((f) => f.slug),
            deprecatedLegacyFunctionSlugs: deprecatedLegacyFunctions.map((f) => f.slug),
            removeNonTargetFunctions: removeMode,
            preservedUnmountedFunctionIds: [...preservedUnmountedFunctionIds],
            removedNonTargetFunctionIds: removedNonTargetFunctions.map((f) => f.functionId),
            removedNonTargetFunctions: removedNonTargetFunctions.map((f) => ({
              functionId: f.functionId,
              slug: f.slug,
              name: f.name,
              status: f.status,
            })),
          },
          refs,
          traceId,
        });
        this.storage.appendAudit({
          actorKind: attr.actorKind,
          actorId: attr.actorId,
          action: "native_preset.replace",
          targetKind: "system",
          targetId: "factory-preset:native-replacement",
          decision: "allow",
          reason: `mode=native-replacement;bots=10;activeMounts=10;published=${functionsPublished};unpublished=${functionsUnpublished};retired=${retiredBotIds.length};created=${createdBotIds.length};reused=${reusedBotIds.length};changed=${String(changed)}${removeMode ? `;removeNonTarget=true;removedNonTarget=${removedNonTargetFunctions.length};preservedUnmounted=${preservedUnmountedFunctionIds.length}` : ""}${reasonText ? `;reason=${reasonText}` : ""}`,
          traceId,
          eventId: evt.eventId,
          onBehalfOf: attr.onBehalfOf,
          recordedBy: attr.recordedBy,
          delegationRef: attr.delegationRef,
        });

        return {
          mode: "native-replacement" as const,
          alreadyReplaced: !changed,
          changed,
          replacedAt,
          activeBots: activeAgentBots.length,
          activeMounts: activeMountsAfter,
          flagshipBotId: flagshipId,
          flagshipAvoidFrozen,
          defaultBotId: flagshipId,
          roleBotIds,
          reusedBotIds,
          createdBotIds,
          reactivatedBotIds,
          renamedBotIds,
          versionUpdatedBotIds,
          avoidFrozenBotIds,
          retiredBotIds,
          preexistingRetiredBotIds,
          preexistingRetiredMembershipsDeactivated,
          preexistingRetiredStreamLeaderHandovers,
          unmountedMounts,
          mountedFunctions,
          membershipsDeactivated,
          pmHandovers,
          streamLeaderHandovers,
          functions: functionResults,
          functionsPublished,
          functionsUnpublished,
          publishedFunctionSlugs,
          unpublishedFunctionSlugs,
          preservedBusinessFunctions,
          preservedBusinessFunctionSlugs: preservedBusinessFunctions.map((f) => f.slug),
          deprecatedLegacyFunctions,
          deprecatedLegacyFunctionSlugs: deprecatedLegacyFunctions.map((f) => f.slug),
          removeNonTargetFunctions: removeMode,
          preservedUnmountedFunctionIds,
          removedNonTargetFunctionIds: removedNonTargetFunctions.map((f) => f.functionId),
          removedNonTargetFunctions,
          traceId,
          eventId: evt.eventId,
        } satisfies NativePresetReplacementResult;
        });
        committed = true;
        return okResult(out, [
          { kind: "invalidate_skills", reason: "native_preset_replaced" },
          { kind: "refresh_panel", scope: "bots" },
          { kind: "refresh_panel", scope: "projects" },
          { kind: "refresh_panel", scope: "overview" },
        ]);
      } finally {
        trackedPersonaWrites = this.storage.takePersonaWritesTracking();
      }
    } catch (err) {
      // P2-3: the control-DB transaction has already rolled back (inImmediateTx throws after
      // ROLLBACK). Best-effort delete persona files that were newly created by this failed
      // transaction and are no longer referenced by any `sf_docs` row. A cleanup failure must
      // never mask the original error — it is appended as a warning only.
      if (!committed && trackedPersonaWrites.length > 0) {
        try {
          const cleanup = this.storage.cleanupOrphanedPersonaWrites(trackedPersonaWrites);
          if (cleanup.failed.length > 0) {
            cleanupWarning = `；回滚后孤儿人设文件清理告警（不影响事务已完整回滚）：${cleanup.failed.join(", ")}`;
          }
        } catch (cleanupErr) {
          cleanupWarning = `；回滚后孤儿人设文件清理告警（不影响事务已完整回滚）：${cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)}`;
        }
      }
      return errResult(
        errorCodeOf(err) ?? "NATIVE_PRESET_REPLACE_FAILED",
        (err instanceof Error ? err.message : String(err)) + cleanupWarning,
      );
    }
  }


  // ── v3.2 Remote Station: Runtime Nodes (`sf_runtime_nodes`) ───────────────

  listRuntimeNodes(): DomainResult<readonly RuntimeNodeView[]> {
    try {
      return okResult(this.storage.listRuntimeNodes());
    } catch (err) {
      return errResult("STATION_LIST_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  getRuntimeNode(nodeId: string): DomainResult<RuntimeNodeView> {
    try {
      const id = typeof nodeId === "string" ? nodeId.trim() : "";
      if (!id) return errResult("INVALID_STATION_ID", "驻点标识不能为空");
      const node = this.storage.getRuntimeNode(id);
      if (!node) return errResult("RUNTIME_NODE_NOT_FOUND", `驻点不存在：${id}`);
      return okResult(node);
    } catch (err) {
      return errResult("STATION_GET_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  createRuntimeNode(
    input: CreateRuntimeNodeInput,
    actorId: string,
    options?: CallAttributionOptions,
  ): DomainResult<RuntimeNodeView> {
    const normalized = normalizeCreateRuntimeNodeInput(input);
    if (!normalized.ok) return errResult(normalized.code, normalized.message);
    const attr = stationAttribution(options, actorId, "panel:stations");
    const attrCheck = validateAttributionEnvelope(attr);
    if (!attrCheck.ok) return errResult("INVALID_ATTRIBUTION", attrCheck.reason ?? "四格归属留痕校验失败");
    const fields = normalized.value;
    try {
      const created = this.storage.runControlTx(() => {
        if (this.storage.listRuntimeNodes().some((n) => n.name === fields.name)) {
          throw codedError("STATION_NAME_CONFLICT", `已存在同名驻点「${fields.name}」`);
        }
        const node = this.storage.insertRuntimeNode(fields);
        const traceId = nextId("trace");
        const evt = this.storage.appendEvent({
          type: "station.created",
          actor: { kind: attr.actorKind, id: attr.actorId },
          subject: { kind: "runtime_node", id: node.nodeId },
          payload: { nodeId: node.nodeId, name: node.name, transport: node.transport, enabled: node.enabled },
          refs: [{ kind: "runtime_node", id: node.nodeId }],
          traceId,
        });
        this.storage.appendAudit({
          actorKind: attr.actorKind,
          actorId: attr.actorId,
          action: "station.create",
          targetKind: "runtime_node",
          targetId: node.nodeId,
          decision: "allow",
          reason: "owner_created_station",
          traceId,
          eventId: evt.eventId,
          onBehalfOf: attr.onBehalfOf,
          recordedBy: attr.recordedBy,
          delegationRef: attr.delegationRef,
        });
        return node;
      });
      return okResult(created, [{ kind: "refresh_panel", scope: "stations" }]);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (errorCodeOf(err) === "STATION_NAME_CONFLICT" || /UNIQUE constraint failed: sf_runtime_nodes/i.test(msg)) {
        return errResult("STATION_NAME_CONFLICT", `已存在同名驻点「${fields.name}」`);
      }
      return stationFailure(err, "STATION_CREATE_FAILED");
    }
  }

  updateRuntimeNode(
    nodeId: string,
    patch: UpdateRuntimeNodePatch,
    actorId: string,
    options?: CallAttributionOptions,
  ): DomainResult<RuntimeNodeView> {
    const id = typeof nodeId === "string" ? nodeId.trim() : "";
    if (!id) return errResult("INVALID_STATION_ID", "驻点标识不能为空");
    const normalized = normalizeUpdateRuntimeNodePatch(patch);
    if (!normalized.ok) return errResult(normalized.code, normalized.message);
    const attr = stationAttribution(options, actorId, "panel:stations");
    const attrCheck = validateAttributionEnvelope(attr);
    if (!attrCheck.ok) return errResult("INVALID_ATTRIBUTION", attrCheck.reason ?? "四格归属留痕校验失败");
    const p = normalized.value;
    try {
      const existing = this.storage.getRuntimeNode(id);
      if (!existing) return errResult("RUNTIME_NODE_NOT_FOUND", `驻点不存在：${id}`);
      const changed: string[] = [];
      if (p.name !== undefined && p.name !== existing.name) changed.push("name");
      if (p.host !== undefined && p.host !== existing.host) changed.push("host");
      if (p.sshUser !== undefined && p.sshUser !== existing.sshUser) changed.push("sshUser");
      if (p.port !== undefined && p.port !== existing.port) changed.push("port");
      if (p.workDir !== undefined && p.workDir !== existing.workDir) changed.push("workDir");
      if (p.nodeExe !== undefined && p.nodeExe !== existing.nodeExe) changed.push("nodeExe");
      if (p.dshEntry !== undefined && p.dshEntry !== existing.dshEntry) changed.push("dshEntry");
      if (p.dshHome !== undefined && p.dshHome !== existing.dshHome) changed.push("dshHome");
      if (p.profile !== undefined && p.profile !== existing.profile) changed.push("profile");
      if (p.enabled !== undefined && p.enabled !== existing.enabled) changed.push("enabled");
      if (changed.length === 0) return okResult(existing, []);
      if (changed.includes("name") && p.name !== undefined) {
        if (this.storage.listRuntimeNodes().some((n) => n.nodeId !== id && n.name === p.name)) {
          return errResult("STATION_NAME_CONFLICT", `已存在同名驻点「${p.name}」`);
        }
      }
      // Connection-locating fields changed → the previous probe / init proof no longer applies.
      const locating = new Set(["host", "sshUser", "port", "workDir", "nodeExe", "dshEntry", "dshHome", "profile"]);
      const resetProbe = changed.some((k) => locating.has(k));
      const updated = this.storage.runControlTx(() => {
        const row = this.storage.updateRuntimeNodeRow(id, { ...p, resetProbe });
        if (!row) throw codedError("RUNTIME_NODE_NOT_FOUND", `驻点不存在：${id}`);
        const traceId = nextId("trace");
        const evt = this.storage.appendEvent({
          type: "station.updated",
          actor: { kind: attr.actorKind, id: attr.actorId },
          subject: { kind: "runtime_node", id },
          payload: {
            nodeId: id,
            name: row.name,
            transport: row.transport,
            enabled: row.enabled,
            changedFields: changed,
          },
          refs: [{ kind: "runtime_node", id }],
          traceId,
        });
        this.storage.appendAudit({
          actorKind: attr.actorKind,
          actorId: attr.actorId,
          action: "station.update",
          targetKind: "runtime_node",
          targetId: id,
          decision: "allow",
          reason: "owner_updated_station",
          traceId,
          eventId: evt.eventId,
          onBehalfOf: attr.onBehalfOf,
          recordedBy: attr.recordedBy,
          delegationRef: attr.delegationRef,
        });
        return row;
      });
      return okResult(updated, [{ kind: "refresh_panel", scope: "stations" }]);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (errorCodeOf(err) === "STATION_NAME_CONFLICT" || /UNIQUE constraint failed: sf_runtime_nodes/i.test(msg)) {
        return errResult("STATION_NAME_CONFLICT", "已存在同名驻点");
      }
      return stationFailure(err, "STATION_UPDATE_FAILED");
    }
  }

  /**
   * Internal / service probe writer: updates only probe / init / worker-state fields + bumps
   * updated_at. Emits one lightweight `station.probe_recorded` event; no audit spam, no network I/O.
   */
  recordRuntimeNodeProbe(
    nodeId: string,
    update: RecordRuntimeNodeProbeInput,
    actorId?: string,
    options?: CallAttributionOptions,
  ): DomainResult<RuntimeNodeView> {
    const id = typeof nodeId === "string" ? nodeId.trim() : "";
    if (!id) return errResult("INVALID_STATION_ID", "驻点标识不能为空");
    const normalized = normalizeRuntimeNodeProbeInput(update);
    if (!normalized.ok) return errResult(normalized.code, normalized.message);
    const attr = stationAttribution(options, actorId, "station:probe");
    const attrCheck = validateAttributionEnvelope(attr);
    if (!attrCheck.ok) return errResult("INVALID_ATTRIBUTION", attrCheck.reason ?? "四格归属留痕校验失败");
    try {
      const updated = this.storage.runControlTx(() => {
        const row = this.storage.recordRuntimeNodeProbe(id, normalized.value);
        if (!row) throw codedError("RUNTIME_NODE_NOT_FOUND", `驻点不存在：${id}`);
        this.storage.appendEvent({
          type: "station.probe_recorded",
          actor: { kind: attr.actorKind, id: attr.actorId },
          subject: { kind: "runtime_node", id },
          payload: {
            nodeId: id,
            status: row.lastProbeStatus,
            hasWorkerState: normalized.value.workerState !== undefined,
            lastInitAt: row.lastInitAt,
          },
          refs: [{ kind: "runtime_node", id }],
          traceId: nextId("trace"),
        });
        return row;
      });
      return okResult(updated, [{ kind: "refresh_panel", scope: "stations" }]);
    } catch (err) {
      return stationFailure(err, "STATION_PROBE_FAILED");
    }
  }

  /**
   * Narrow, throttled worker-state cache refresh from an already-fetched `Invoke-Status.worker`
   * (or an equivalent remote snapshot). Only `worker_state_json` + `updated_at` change; probe
   * status / detail / timestamps, events and audit rows are deliberately untouched (no effects,
   * no panel refresh: status polling must not turn into write/event storms). Existing fields
   * not present in the patch (e.g. a workspace summary from an earlier probe) are preserved.
   */
  cacheRuntimeNodeWorkerState(
    nodeId: string,
    update: RuntimeNodeWorkerStateCacheInput,
  ): DomainResult<RuntimeNodeView> {
    const id = typeof nodeId === "string" ? nodeId.trim() : "";
    if (!id) return errResult("INVALID_STATION_ID", "驻点标识不能为空");
    const normalized = normalizeRuntimeNodeWorkerStateCacheInput(update);
    if (!normalized.ok) return errResult(normalized.code, normalized.message);
    try {
      const existing = this.storage.getRuntimeNode(id);
      if (!existing) return errResult("RUNTIME_NODE_NOT_FOUND", `驻点不存在：${id}`);
      const patch = normalized.value;
      const next: Record<string, unknown> = {
        ...existing.workerState,
        ...patch,
        checkedAt: patch.checkedAt ?? nowIso(),
        source: patch.source ?? "status",
      };
      // Never let an old worker's status (no workspace summary) erase one learned by probe/initialize.
      if (patch.workspace === undefined && existing.workerState.workspace !== undefined) {
        next.workspace = existing.workerState.workspace;
      }
      const prev = existing.workerState;
      const prevHb = typeof prev.heartbeatAt === "string" ? prev.heartbeatAt : "";
      const nextHb = typeof next.heartbeatAt === "string" ? next.heartbeatAt : "";
      if (prevHb && nextHb && prevHb === nextHb) {
        const prevAt = Date.parse(typeof prev.checkedAt === "string" ? prev.checkedAt : "");
        const nextAt = Date.parse(typeof next.checkedAt === "string" ? next.checkedAt : "");
        if (
          Number.isFinite(prevAt)
          && Number.isFinite(nextAt)
          && nextAt >= prevAt
          && nextAt - prevAt < STATION_WORKER_STATE_CACHE_MIN_INTERVAL_MS
        ) {
          return okResult(existing, []);
        }
      }
      if (JSON.stringify(prev) === JSON.stringify(next)) return okResult(existing, []);
      const row = this.storage.cacheRuntimeNodeWorkerState(id, next);
      if (!row) return errResult("RUNTIME_NODE_NOT_FOUND", `驻点不存在：${id}`);
      return okResult(row, []);
    } catch (err) {
      return stationFailure(err, "STATION_WORKER_STATE_CACHE_FAILED");
    }
  }

  deleteRuntimeNode(
    nodeId: string,
    actorId: string,
    options?: CallAttributionOptions,
  ): DomainResult<{ readonly deleted: true; readonly nodeId: string }> {
    const id = typeof nodeId === "string" ? nodeId.trim() : "";
    if (!id) return errResult("INVALID_STATION_ID", "驻点标识不能为空");
    const attr = stationAttribution(options, actorId, "panel:stations");
    const attrCheck = validateAttributionEnvelope(attr);
    if (!attrCheck.ok) return errResult("INVALID_ATTRIBUTION", attrCheck.reason ?? "四格归属留痕校验失败");
    try {
      const out = this.storage.runControlTx(() => {
        const existing = this.storage.getRuntimeNode(id);
        if (!existing) throw codedError("RUNTIME_NODE_NOT_FOUND", `驻点不存在：${id}`);
        if (this.storage.countActiveMembershipsForRuntimeNode(id) > 0) {
          throw codedError("RUNTIME_NODE_IN_USE", "仍有项目成员会话以该驻点为运行位置；请先到对应项目的「项目管理 → 运行位置」改回本机或其它驻点");
        }
        if (this.storage.countActiveStationTasksForNode(id) > 0) {
          throw codedError("STATION_HAS_ACTIVE_TASKS", "该驻点仍有未结束任务，不能移除本地登记");
        }
        if (!this.storage.deleteRuntimeNodeRow(id)) {
          throw codedError("RUNTIME_NODE_NOT_FOUND", `驻点不存在：${id}`);
        }
        const traceId = nextId("trace");
        const evt = this.storage.appendEvent({
          type: "station.deleted",
          actor: { kind: attr.actorKind, id: attr.actorId },
          subject: { kind: "runtime_node", id },
          payload: { nodeId: id, name: existing.name },
          refs: [{ kind: "runtime_node", id }],
          traceId,
        });
        this.storage.appendAudit({
          actorKind: attr.actorKind,
          actorId: attr.actorId,
          action: "station.delete",
          targetKind: "runtime_node",
          targetId: id,
          decision: "allow",
          reason: "owner_removed_station_registration",
          traceId,
          eventId: evt.eventId,
          onBehalfOf: attr.onBehalfOf,
          recordedBy: attr.recordedBy,
          delegationRef: attr.delegationRef,
        });
        return { deleted: true as const, nodeId: id };
      });
      return okResult(out, [{ kind: "refresh_panel", scope: "stations" }]);
    } catch (err) {
      return stationFailure(err, "STATION_DELETE_FAILED");
    }
  }

  // ── v3.3 Membership runtime location (project member session scope) ────────

  /**
   * Owner-only runtime location switch for one active project membership (member session).
   * Never changes bot/session identity or other seats of the same BOT; `null` resets to local.
   */
  setMembershipRuntimeNode(
    membershipId: string,
    rawNodeId: string | null,
    actorId: string,
    options?: SetMembershipRuntimeNodeOptions,
  ): DomainResult<SetMembershipRuntimeNodeResult & { readonly bindingEpoch: number }> {
    const id = typeof membershipId === "string" ? membershipId.trim() : "";
    if (!id) return errResult("MEMBERSHIP_NOT_FOUND", "项目成员会话不存在");
    let nextNodeId: string | null;
    if (rawNodeId === null) {
      nextNodeId = null;
    } else if (typeof rawNodeId === "string") {
      nextNodeId = rawNodeId.trim();
      if (nextNodeId.length === 0) {
        return errResult("INVALID_RUNTIME_NODE_ID", "驻点标识不能为空字符串；传 null 表示本机默认");
      }
    } else {
      return errResult("INVALID_RUNTIME_NODE_ID", "驻点标识必须是字符串或 null");
    }
    const attr = stationAttribution(options, actorId, "panel:governance");
    const attrCheck = validateAttributionEnvelope(attr);
    if (!attrCheck.ok) return errResult("INVALID_ATTRIBUTION", attrCheck.reason ?? "四格归属留痕校验失败");
    try {
      const stationStore = (this.storage as unknown as {
        m5Stations?: {
          ensureBindingEpochColumn?: () => void;
          getMembershipBindingEpoch?: (membershipId: string) => number;
        };
      }).m5Stations;
      stationStore?.ensureBindingEpochColumn?.();
      // P0-09 O6: read + expectation check + CAS update all live in ONE runControlTx; any
      // concurrent switch loses the CAS instead of overwriting the winner.
      const outcome = this.storage.runControlTx(() => {
        const existing = this.storage.getProjectMembership(id);
        if (!existing) throw codedError("MEMBERSHIP_NOT_FOUND", `项目成员会话不存在：${id}`);
        if (existing.status !== "active") throw codedError("MEMBERSHIP_INACTIVE", `项目成员会话已停用：${id}`);
        if (nextNodeId !== null) {
          if (this.storage.getProjectStatusById(existing.projectId) === "archived") {
            throw codedError("PROJECT_ARCHIVED", `项目已归档，不能为成员会话绑定远端驻点：${existing.projectId}`);
          }
          const boundBot = this.storage.getBotDetail(existing.botId);
          if (!boundBot || boundBot.status === "retired") {
            throw codedError("BOT_RETIRED", `BOT 已退役，不能为其成员会话绑定远端驻点：${existing.botId}`);
          }
          const node = this.storage.getRuntimeNode(nextNodeId);
          if (!node) throw codedError("RUNTIME_NODE_NOT_FOUND", `驻点不存在：${nextNodeId}`);
          if (!node.enabled) throw codedError("RUNTIME_NODE_DISABLED", `驻点已停用，不能绑定：${node.name}`);
        }
        const bindingEpoch = stationStore?.getMembershipBindingEpoch?.(id) ?? 0;
        if (options?.expectedBindingEpoch !== undefined && options.expectedBindingEpoch !== bindingEpoch) {
          throw codedError("BINDING_EPOCH_CONFLICT", `席位绑定代次已变更（expected=${String(options.expectedBindingEpoch)}, actual=${String(bindingEpoch)}），请刷新后重试`);
        }
        if (options?.expectedRuntimeNodeId !== undefined
          && (options.expectedRuntimeNodeId ?? null) !== (existing.runtimeNodeId ?? null)) {
          throw codedError("RUNTIME_NODE_CONFLICT", `席位运行位置已变更（expected=${String(options.expectedRuntimeNodeId)}, actual=${String(existing.runtimeNodeId)}），请刷新后重试`);
        }
        if (existing.runtimeNodeId === nextNodeId) {
          return { membership: existing, previousNodeId: existing.runtimeNodeId, changed: false, bindingEpoch };
        }
        const matched = (this.storage as unknown as {
          setMembershipRuntimeNode: (
            membershipId: string,
            runtimeNodeId: string | null,
            cas?: { readonly expectedRuntimeNodeId?: string | null; readonly expectedBindingEpoch?: number },
          ) => boolean;
        }).setMembershipRuntimeNode(id, nextNodeId, {
          ...(options?.expectedRuntimeNodeId !== undefined ? { expectedRuntimeNodeId: options.expectedRuntimeNodeId } : {}),
          ...(options?.expectedBindingEpoch !== undefined ? { expectedBindingEpoch: options.expectedBindingEpoch } : {}),
        });
        if (!matched) throw codedError("MEMBERSHIP_RUNTIME_NODE_CONFLICT", `项目成员会话不存在、已停用，或其所属项目已归档 / BOT 已退役：${id}`);
        const traceId = nextId("trace");
        const refs: Array<{ readonly kind: string; readonly id: string }> = [
          { kind: "membership", id },
          { kind: "project", id: existing.projectId },
          { kind: "bot", id: existing.botId },
        ];
        if (nextNodeId !== null) refs.push({ kind: "runtime_node", id: nextNodeId });
        const evt = this.storage.appendEvent({
          type: "membership.runtime_node_changed",
          actor: { kind: attr.actorKind, id: attr.actorId },
          subject: { kind: "membership", id },
          payload: {
            membershipId: id,
            projectId: existing.projectId,
            botId: existing.botId,
            previousNodeId: existing.runtimeNodeId,
            runtimeNodeId: nextNodeId,
            bindingEpoch: bindingEpoch + 1,
          },
          refs,
          traceId,
        });
        this.storage.appendAudit({
          actorKind: attr.actorKind,
          actorId: attr.actorId,
          action: "membership.runtime_node_changed",
          targetKind: "membership",
          targetId: id,
          decision: "allow",
          reason: nextNodeId !== null ? "owner_bound_runtime_node" : "owner_reset_local",
          traceId,
          eventId: evt.eventId,
          onBehalfOf: attr.onBehalfOf,
          recordedBy: attr.recordedBy,
          delegationRef: attr.delegationRef,
        });
        const fresh = this.storage.getProjectMembership(id);
        if (!fresh) throw codedError("MEMBERSHIP_NOT_FOUND", `项目成员会话不存在：${id}`);
        return { membership: fresh, previousNodeId: existing.runtimeNodeId, changed: true, bindingEpoch: bindingEpoch + 1 };
      });
      return okResult(outcome, [
        { kind: "refresh_panel", scope: "projects" },
        { kind: "refresh_panel", scope: "stations" },
        { kind: "refresh_panel", scope: "bots" },
      ]);
    } catch (err) {
      return stationFailure(err, "MEMBERSHIP_RUNTIME_NODE_SET_FAILED");
    }
  }

  /**
   * Dispatcher hot-path read: synchronous, active membership only. Storage errors are NOT caught
   * (a remote seat must never silently fall back to local on a read failure).
   */
  getMembershipRuntimeNode(membershipId: string): string | null {
    if (typeof membershipId !== "string" || membershipId.trim().length === 0) return null;
    return this.storage.getMembershipRuntimeNode(membershipId.trim());
  }

  countActiveMembershipsForRuntimeNode(nodeId: string): number {
    if (typeof nodeId !== "string" || nodeId.trim().length === 0) return 0;
    return this.storage.countActiveMembershipsForRuntimeNode(nodeId.trim());
  }

  // ── v3.2 Remote Station: Durable station tasks ─────────────────────────────

  createStationTaskIfAbsent(
    input: CreateStationTaskInput,
    actorId?: string,
    options?: CallAttributionOptions,
  ): DomainResult<{ readonly task: StationTaskView; readonly created: boolean }> {
    if (!isStationRecord(input)) return errResult("INVALID_STATION_TASK_INPUT", "任务入队参数必须是对象");
    const nodeId = typeof input.nodeId === "string" ? input.nodeId.trim() : "";
    const botId = typeof input.botId === "string" ? input.botId.trim() : "";
    const roomId = typeof input.roomId === "string" ? input.roomId.trim() : "";
    const roomMessageId = typeof input.roomMessageId === "string" ? input.roomMessageId.trim() : "";
    const threadId = typeof input.threadId === "string" ? input.threadId.trim() : "";
    const projectId =
      input.projectId === null || input.projectId === undefined
        ? null
        : typeof input.projectId === "string"
          ? (input.projectId.trim() || null)
          : "";
    const membershipId = typeof input.membershipId === "string" ? input.membershipId.trim() : "";
    if (!nodeId || !botId || !roomId || !roomMessageId || !threadId || !membershipId) {
      return errResult("INVALID_STATION_TASK_INPUT", "节点、BOT、成员、房间、消息与讨论串标识均不能为空");
    }
    if (typeof projectId !== "string" && projectId !== null) {
      return errResult("INVALID_STATION_TASK_INPUT", "projectId 必须是字符串或 null");
    }
    const rawHop = input.hopCount === undefined ? 0 : input.hopCount;
    if (typeof rawHop !== "number" || !Number.isInteger(rawHop) || rawHop < 0 || rawHop > 16) {
      return errResult("INVALID_STATION_TASK_HOP", "hopCount 必须是 0..16 的整数");
    }
    if (input.promptText !== undefined && typeof input.promptText !== "string") {
      return errResult("INVALID_STATION_TASK_INPUT", "promptText 必须是字符串");
    }
    const promptText = typeof input.promptText === "string" ? input.promptText : "";
    if (input.payload !== undefined && !isStationRecord(input.payload)) {
      return errResult("INVALID_STATION_TASK_PAYLOAD", "payload 必须是对象");
    }
    const payload: Record<string, unknown> = input.payload ?? {};
    const attr = stationAttribution(options, actorId, "station:dispatch");
    const attrCheck = validateAttributionEnvelope(attr);
    if (!attrCheck.ok) return errResult("INVALID_ATTRIBUTION", attrCheck.reason ?? "四格归属留痕校验失败");
    try {
      // Idempotent get-or-create per project member session: same (room_message_id, membership_id)
      // returns the existing row and never resets state (same BOT may hold several seats).
      const existing = this.storage.findStationTaskByRoomMembership(roomMessageId, membershipId);
      if (existing) return okResult({ task: existing, created: false }, []);
      const node = this.storage.getRuntimeNode(nodeId);
      if (!node) return errResult("RUNTIME_NODE_NOT_FOUND", `驻点不存在：${nodeId}`);
      const bot = this.storage.getBotDetail(botId);
      if (!bot) return errResult("BOT_NOT_FOUND", `BOT not found: ${botId}`);
      const sourceMessage = this.storage.getRoomMessage(roomMessageId);
      if (!sourceMessage) return errResult("STATION_ROOM_MESSAGE_NOT_FOUND", `原消息不存在：${roomMessageId}`);
      if (sourceMessage.roomId !== roomId) {
        return errResult("STATION_ROOM_MESSAGE_MISMATCH", "roomMessageId 不属于指定房间 roomId");
      }
      const membership = this.storage.getProjectMembership(membershipId);
      if (!membership) return errResult("MEMBERSHIP_NOT_FOUND", `项目成员会话不存在：${membershipId}`);
      if (membership.status !== "active") return errResult("MEMBERSHIP_INACTIVE", `项目成员会话已停用：${membershipId}`);
      if (membership.botId !== botId) return errResult("MEMBERSHIP_BOT_MISMATCH", "membershipId 不属于指定 BOT");
      if (projectId !== null && membership.projectId !== projectId) {
        return errResult("MEMBERSHIP_PROJECT_MISMATCH", "membershipId 不属于指定项目");
      }
      const outcome = this.storage.runControlTx(() => {
        const again = this.storage.findStationTaskByRoomMembership(roomMessageId, membershipId);
        if (again) return { task: again, created: false as const };
        const task = this.storage.createStationTaskRow({
          nodeId,
          nodeNameSnapshot: node.name,
          botId,
          botNameSnapshot: bot.name,
          projectId,
          roomId,
          roomMessageId,
          membershipId,
          threadId,
          hopCount: rawHop,
          promptText,
          payload,
        });
        const traceId = nextId("trace");
        const evt = this.storage.appendEvent({
          type: "station.task.enqueued",
          actor: { kind: attr.actorKind, id: attr.actorId },
          subject: { kind: "station_task", id: task.taskId },
          payload: {
            taskId: task.taskId,
            nodeId,
            botId,
            membershipId,
            roomId,
            roomMessageId,
            threadId,
            hopCount: rawHop,
            status: task.status,
          },
          refs: [
            { kind: "station_task", id: task.taskId },
            { kind: "runtime_node", id: nodeId },
            { kind: "bot", id: botId },
            { kind: "membership", id: membershipId },
            { kind: "room_message", id: roomMessageId },
          ],
          traceId,
        });
        this.storage.appendAudit({
          actorKind: attr.actorKind,
          actorId: attr.actorId,
          action: "station.task.enqueued",
          targetKind: "station_task",
          targetId: task.taskId,
          decision: "allow",
          reason: "remote_station_task_enqueued",
          traceId,
          eventId: evt.eventId,
          onBehalfOf: attr.onBehalfOf,
          recordedBy: attr.recordedBy,
          delegationRef: attr.delegationRef,
        });
        return { task, created: true as const };
      });
      if (!outcome.created) return okResult(outcome, []);
      return okResult(outcome, [
        { kind: "refresh_panel", scope: "projects" },
        { kind: "refresh_panel", scope: "stations" },
      ]);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/UNIQUE constraint failed: sf_station_tasks/i.test(msg)) {
        const raced = this.storage.findStationTaskByRoomMembership(roomMessageId, membershipId);
        if (raced) return okResult({ task: raced, created: false }, []);
      }
      return stationFailure(err, "STATION_TASK_CREATE_FAILED");
    }
  }

  getStationTask(taskId: string): DomainResult<StationTaskView> {
    try {
      const id = typeof taskId === "string" ? taskId.trim() : "";
      if (!id) return errResult("INVALID_STATION_TASK_ID", "任务标识不能为空");
      const task = this.storage.getStationTask(id);
      if (!task) return errResult("STATION_TASK_NOT_FOUND", `Station task not found: ${id}`);
      return okResult(task);
    } catch (err) {
      return errResult("STATION_TASK_GET_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * Dispatcher read-only lookup: durable station task for one (room message, project membership)
   * pair. Same BOT in another seat has its own task/reply; replay never redirects an existing task.
   */
  findStationTaskByRoomMembership(roomMessageId: string, membershipId: string): StationTaskView | null {
    const mid = typeof roomMessageId === "string" ? roomMessageId.trim() : "";
    const seg = typeof membershipId === "string" ? membershipId.trim() : "";
    if (!mid || !seg) return null;
    return this.storage.findStationTaskByRoomMembership(mid, seg) ?? null;
  }

  listStationTasks(opts?: {
    readonly nodeId?: string;
    readonly limit?: number;
    readonly activeOnly?: boolean;
  }): DomainResult<readonly StationTaskView[]> {
    try {
      const nodeId = typeof opts?.nodeId === "string" && opts.nodeId.trim().length > 0 ? opts.nodeId.trim() : undefined;
      const rawLimit = typeof opts?.limit === "number" && Number.isFinite(opts.limit) ? Math.trunc(opts.limit) : 50;
      const limit = Math.min(200, Math.max(1, rawLimit));
      return okResult(
        this.storage.listStationTasks({ nodeId, activeOnly: opts?.activeOnly === true, limit }),
      );
    } catch (err) {
      return errResult("STATION_TASK_LIST_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  listActiveStationTasks(): DomainResult<readonly StationTaskView[]> {
    try {
      return okResult(this.storage.listActiveStationTasks());
    } catch (err) {
      return errResult("STATION_TASK_LIST_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /**
   * Trusted host relay state update (never exposed on EngineForTools). Validates the state
   * machine, terminal immutability, `replied` reply/timestamp invariants and result honesty.
   */
  updateStationTaskState(
    taskId: string,
    patch: StationTaskStatePatch,
    actorId?: string,
    options?: CallAttributionOptions,
  ): DomainResult<StationTaskView> {
    const id = typeof taskId === "string" ? taskId.trim() : "";
    if (!id) return errResult("INVALID_STATION_TASK_ID", "任务标识不能为空");
    if (!isStationRecord(patch)) return errResult("INVALID_STATION_TASK_INPUT", "任务状态更新必须是对象");
    const attr = stationAttribution(options, actorId, "station:relay");
    const attrCheck = validateAttributionEnvelope(attr);
    if (!attrCheck.ok) return errResult("INVALID_ATTRIBUTION", attrCheck.reason ?? "四格归属留痕校验失败");
    try {
      const existing = this.storage.getStationTask(id);
      if (!existing) return errResult("STATION_TASK_NOT_FOUND", `Station task not found: ${id}`);
      const p = patch as StationTaskStatePatch;
      const fields: Record<string, unknown> = {};
      if (p.status !== undefined) {
        if (!isStationTaskStatus(p.status)) {
          return errResult("INVALID_STATION_TASK_STATUS", `未知任务状态：${String(p.status)}`);
        }
        fields.status = p.status;
      }
      for (const key of ["errorCode", "errorDetail", "lastError", "resultText", "sessionId"] as const) {
        const value = p[key];
        if (value === undefined) continue;
        if (typeof value !== "string") return errResult("INVALID_STATION_TASK_INPUT", `${key} 必须是字符串`);
        fields[key] = value;
      }
      if (p.resultJson !== undefined) {
        if (!isStationRecord(p.resultJson)) return errResult("INVALID_STATION_TASK_RESULT_JSON", "resultJson 必须是对象");
        fields.resultJson = p.resultJson;
      }
      if (p.artifacts !== undefined) {
        if (!Array.isArray(p.artifacts)) return errResult("INVALID_STATION_TASK_ARTIFACTS", "artifacts 必须是数组");
        fields.artifacts = p.artifacts;
      }
      for (const key of [
        "submittedAt",
        "acceptedAt",
        "startedAt",
        "completedAt",
        "ackedAt",
        "repliedAt",
        "nextRetryAt",
        "replyMessageId",
      ] as const) {
        const value = p[key];
        if (value === undefined) continue;
        if (value !== null && typeof value !== "string") {
          return errResult("INVALID_STATION_TASK_INPUT", `${key} 必须是时间戳字符串或 null`);
        }
        fields[key] = typeof value === "string" ? (value.trim().length > 0 ? value.trim() : null) : null;
      }
      if (p.attempts !== undefined) {
        if (typeof p.attempts !== "number" || !Number.isInteger(p.attempts) || p.attempts < 0) {
          return errResult("INVALID_STATION_TASK_ATTEMPTS", "attempts 必须是非负整数");
        }
        fields.attempts = p.attempts;
      }

      const from = existing.status;
      const to = (fields.status as StationTaskStatus | undefined) ?? from;
      if (fields.status !== undefined && !canTransitionStationTask(from, to)) {
        return errResult("STATION_TASK_STATE_CONFLICT", `任务状态不能从 ${from} 变更为 ${to}`);
      }
      if (fields.status !== undefined && to !== from) {
        if (to === "submitted") {
          if (fields.submittedAt === undefined) fields.submittedAt = nowIso();
          if (fields.attempts === undefined) fields.attempts = existing.attempts + 1;
        } else if (to === "accepted") {
          if (fields.acceptedAt === undefined) fields.acceptedAt = nowIso();
        } else if (to === "running") {
          if (fields.startedAt === undefined) fields.startedAt = nowIso();
        } else if (to === "completed") {
          if (fields.completedAt === undefined) fields.completedAt = nowIso();
        } else if (to === "replied") {
          if (fields.repliedAt === undefined) fields.repliedAt = nowIso();
          if (fields.completedAt === undefined && existing.completedAt === null) fields.completedAt = nowIso();
        } else if (to === "failed") {
          if (fields.completedAt === undefined && existing.completedAt === null) fields.completedAt = nowIso();
        }
      }

      const nextStatus = to;
      const nextErrorCode = fields.errorCode !== undefined ? String(fields.errorCode) : existing.errorCode;
      if (nextStatus === "failed" && nextErrorCode.trim().length === 0) {
        return errResult("STATION_TASK_ERROR_CODE_REQUIRED", "failed 终态必须提供非空 errorCode");
      }
      if (nextStatus === "failed" && fields.lastError === undefined && existing.lastError.trim().length === 0) {
        const detail = fields.errorDetail !== undefined ? String(fields.errorDetail) : existing.errorDetail;
        fields.lastError = (detail.trim() || nextErrorCode || "station_task_failed").slice(0, 2000);
      }
      const nextResultText = fields.resultText !== undefined ? String(fields.resultText) : existing.resultText;
      const nextArtifacts = fields.artifacts !== undefined ? (fields.artifacts as readonly unknown[]) : existing.artifacts;
      if (
        (nextStatus === "completed" || nextStatus === "replied")
        && nextResultText.trim().length === 0
        && nextArtifacts.length === 0
      ) {
        return errResult("STATION_TASK_RESULT_EMPTY", "completed/replied 任务必须有非空 resultText 或至少一个 artifact");
      }
      if (nextStatus === "replied") {
        const nextReplyId =
          fields.replyMessageId !== undefined ? (fields.replyMessageId as string | null) : existing.replyMessageId;
        if (nextReplyId === null || nextReplyId === "") {
          return errResult("STATION_TASK_REPLY_REQUIRED", "replied 终态必须提供 replyMessageId");
        }
        if (fields.replyMessageId !== undefined || fields.status !== undefined) {
          const replyMsg = this.storage.getRoomMessage(nextReplyId);
          if (!replyMsg) return errResult("STATION_TASK_REPLY_NOT_FOUND", `回复消息不存在：${nextReplyId}`);
          if (replyMsg.roomId !== existing.roomId || replyMsg.botId !== existing.botId) {
            return errResult("STATION_TASK_REPLY_MISMATCH", "回复消息必须属于同一房间且由该任务 BOT 发出");
          }
        }
        if (fields.repliedAt === undefined && existing.repliedAt === null) fields.repliedAt = nowIso();
        if (fields.repliedAt === null) {
          return errResult("STATION_TASK_REPLY_REQUIRED", "replied 终态必须提供 repliedAt");
        }
      }

      const effective: Record<string, unknown> = {};
      const existingRecord = existing as unknown as Record<string, unknown>;
      for (const [key, value] of Object.entries(fields)) {
        const current = existingRecord[key];
        const same =
          (value !== null && typeof value === "object") || (current !== null && typeof current === "object")
            ? JSON.stringify(value) === JSON.stringify(current)
            : value === current;
        if (!same) effective[key] = value;
      }
      if (Object.keys(effective).length === 0) return okResult(existing, []);
      if (existing.status === "replied" || existing.status === "failed") {
        // Terminal rows are immutable except for the post-reply outbox-ACK marker. In particular a
        // late failure / result / reply id can never overwrite a terminal task.
        const disallowed = Object.keys(effective).filter((key) => key !== "ackedAt");
        if (disallowed.length > 0) {
          return errResult(
            "STATION_TASK_STATE_CONFLICT",
            `终态任务（${existing.status}）不可再修改：${disallowed.join(", ")}`,
          );
        }
      }
      const updated = this.storage.runControlTx(() => {
        const row = this.storage.updateStationTaskRow(id, effective as StationTaskStatePatch);
        if (!row) throw codedError("STATION_TASK_NOT_FOUND", `Station task not found: ${id}`);
        const traceId = nextId("trace");
        const statusChanged = row.status !== existing.status;
        const type = row.status === "replied" && statusChanged ? "station.task.replied" : "station.task.state_changed";
        const refs: Array<{ readonly kind: string; readonly id: string }> = [
          { kind: "station_task", id },
          { kind: "bot", id: row.botId },
        ];
        if (row.nodeId !== null) refs.push({ kind: "runtime_node", id: row.nodeId });
        const evt = this.storage.appendEvent({
          type,
          actor: { kind: attr.actorKind, id: attr.actorId },
          subject: { kind: "station_task", id },
          payload: {
            taskId: id,
            from: existing.status,
            to: row.status,
            statusChanged,
            attempts: row.attempts,
            errorCode: row.status === "failed" ? row.errorCode.slice(0, 120) : "",
            hasResult: row.resultText.trim().length > 0 || row.artifacts.length > 0,
          },
          refs,
          traceId,
        });
        this.storage.appendAudit({
          actorKind: attr.actorKind,
          actorId: attr.actorId,
          action: type,
          targetKind: "station_task",
          targetId: id,
          decision: "allow",
          reason: statusChanged ? `station_task_${existing.status}_to_${row.status}` : "station_task_fields_updated",
          traceId,
          eventId: evt.eventId,
          onBehalfOf: attr.onBehalfOf,
          recordedBy: attr.recordedBy,
          delegationRef: attr.delegationRef,
        });
        return row;
      });
      return okResult(updated, [
        { kind: "refresh_panel", scope: "projects" },
        { kind: "refresh_panel", scope: "stations" },
      ]);
    } catch (err) {
      return stationFailure(err, "STATION_TASK_STATE_UPDATE_FAILED");
    }
  }

  /**
   * Atomically inserts the one BOT reply for a station task and flips the task to `replied`
   * (`reply_message_id`, `replied_at`, `completed_at`, `result_*`) in the SAME control.sqlite
   * transaction. Replays after `replied` return the existing reply (`createdReply=false`) without
   * inserting a second message or event. The reply actor is always the task BOT's current name
   * (never a human / caller-supplied actor); `dispatch:false` so a remote reply never re-dispatches.
   */
  completeStationTaskWithReply(
    taskId: string,
    replyInput: StationTaskReplyInput,
    resultMeta?: StationTaskResultMeta,
  ): DomainResult<CompleteStationTaskWithReplyResult> {
    const id = typeof taskId === "string" ? taskId.trim() : "";
    if (!id) return errResult("INVALID_STATION_TASK_ID", "任务标识不能为空");
    const body = typeof replyInput?.body === "string" ? replyInput.body.trim() : "";
    if (body.length === 0) return errResult("STATION_TASK_REPLY_EMPTY", "BOT 回复正文不能为空");
    const refs: string[] = Array.isArray(replyInput?.refs) ? replyInput.refs.map((r) => String(r)) : [];
    try {
      const outcome = this.storage.runControlTx(() => {
        const task = this.storage.getStationTask(id);
        if (!task) throw codedError("STATION_TASK_NOT_FOUND", `Station task not found: ${id}`);
        if (task.status === "replied") {
          if (task.replyMessageId === null) {
            throw codedError("STATION_TASK_STATE_CONFLICT", "任务已 replied 但缺少 reply_message_id");
          }
          const existingReply = this.storage.getRoomMessage(task.replyMessageId);
          if (!existingReply) {
            throw codedError("STATION_TASK_STATE_CONFLICT", "任务已 replied 但回复消息不存在");
          }
          return { task, reply: existingReply, createdReply: false as const };
        }
        if (task.status === "failed") {
          throw codedError("STATION_TASK_STATE_CONFLICT", "failed 为终态，不能写入 BOT 回复");
        }
        if (task.replyMessageId !== null) {
          // Defensive recovery: a reply id is already linked — never insert a second message.
          const existingReply = this.storage.getRoomMessage(task.replyMessageId);
          if (!existingReply) {
            throw codedError("STATION_TASK_STATE_CONFLICT", "任务回复关联缺失，无法保证只回一次");
          }
          const now = nowIso();
          const repaired = this.storage.updateStationTaskRow(id, {
            status: "replied",
            repliedAt: task.repliedAt ?? now,
            completedAt: task.completedAt ?? now,
          });
          if (!repaired) throw codedError("STATION_TASK_STATE_CONFLICT", "任务状态冲突");
          const traceId = nextId("trace");
          const repairedEvt = this.storage.appendEvent({
            type: "station.task.replied",
            actor: { kind: "bot", id: task.botId },
            subject: { kind: "station_task", id },
            payload: {
              taskId: id,
              nodeId: task.nodeId,
              botId: task.botId,
              roomId: task.roomId,
              roomMessageId: task.roomMessageId,
              replyMessageId: existingReply.messageId,
              createdReply: false,
              status: "replied",
            },
            refs: [{ kind: "station_task", id }, { kind: "bot", id: task.botId }, { kind: "room_message", id: existingReply.messageId }],
            traceId,
          });
          this.storage.appendAudit({
            actorKind: "bot",
            actorId: task.botId,
            action: "station.task.replied",
            targetKind: "station_task",
            targetId: id,
            decision: "allow",
            reason: "remote_station_reply_recovered",
            traceId,
            eventId: repairedEvt.eventId,
            onBehalfOf: null,
            recordedBy: "domain:station_task_reply",
            delegationRef: null,
          });
          return { task: repaired, reply: existingReply, createdReply: false as const };
        }

        const bot = this.storage.getBotDetail(task.botId);
        if (!bot) throw codedError("BOT_NOT_FOUND", `BOT not found: ${task.botId}`);
        const resultText = resultMeta?.resultText !== undefined ? resultMeta.resultText : task.resultText;
        if (typeof resultText !== "string") {
          throw codedError("INVALID_STATION_TASK_RESULT_META", "resultText 必须是字符串");
        }
        const resultJson = resultMeta?.resultJson !== undefined ? resultMeta.resultJson : task.resultJson;
        if (!isStationRecord(resultJson)) {
          throw codedError("INVALID_STATION_TASK_RESULT_JSON", "resultJson 必须是对象");
        }
        const artifacts = resultMeta?.artifacts !== undefined ? resultMeta.artifacts : task.artifacts;
        if (!Array.isArray(artifacts)) {
          throw codedError("INVALID_STATION_TASK_ARTIFACTS", "artifacts 必须是数组");
        }
        const sessionId = resultMeta?.sessionId !== undefined ? resultMeta.sessionId : task.sessionId;
        if (typeof sessionId !== "string") {
          throw codedError("INVALID_STATION_TASK_RESULT_META", "sessionId 必须是字符串");
        }
        if (resultText.trim().length === 0 && artifacts.length === 0) {
          throw codedError("STATION_TASK_RESULT_EMPTY", "completed/replied 任务必须有非空 resultText 或至少一个 artifact");
        }
        const now = nowIso();
        const artifactsWarning =
          typeof resultJson.artifactsWarning === "string" ? resultJson.artifactsWarning.trim().slice(0, 500) : "";
        const reply = this.storage.postRoomMessage({
          roomId: task.roomId,
          sessionUid: null,
          botId: task.botId,
          actor: bot.name,
          kind: "status",
          body,
          refs,
          threadId: task.threadId,
          hopCount: task.hopCount,
          mentions: [],
          deliveryStatus: "recorded",
          deliveryDetail: {
            senderOrigin: "bot",
            stationTaskId: task.taskId,
            stationNodeId: task.nodeId,
            remoteReply: true,
            ...(artifactsWarning ? { artifactsWarning } : {}),
          },
          dispatch: false,
        });
        if (!reply) throw codedError("STATION_TASK_ROOM_NOT_FOUND", `房间不存在：${task.roomId}`);
        const updated = this.storage.markStationTaskReplied(id, {
          replyMessageId: reply.messageId,
          repliedAt: now,
          completedAt: task.completedAt ?? now,
          resultText,
          resultJson,
          artifacts,
          sessionId,
        });
        if (!updated) throw codedError("STATION_TASK_STATE_CONFLICT", "任务回复 CAS 失败：状态已变化");
        const traceId = nextId("trace");
        const replyRefs: Array<{ readonly kind: string; readonly id: string }> = [
          { kind: "station_task", id },
          { kind: "bot", id: task.botId },
          { kind: "room_message", id: task.roomMessageId },
          { kind: "room_message", id: reply.messageId },
        ];
        if (task.nodeId !== null) replyRefs.push({ kind: "runtime_node", id: task.nodeId });
        const evt = this.storage.appendEvent({
          type: "station.task.replied",
          actor: { kind: "bot", id: task.botId },
          subject: { kind: "station_task", id },
          payload: {
            taskId: id,
            nodeId: task.nodeId,
            botId: task.botId,
            roomId: task.roomId,
            roomMessageId: task.roomMessageId,
            replyMessageId: reply.messageId,
            createdReply: true,
            status: "replied",
          },
          refs: replyRefs,
          traceId,
        });
        this.storage.appendAudit({
          actorKind: "bot",
          actorId: task.botId,
          action: "station.task.replied",
          targetKind: "station_task",
          targetId: id,
          decision: "allow",
          reason: "remote_station_reply_recorded",
          traceId,
          eventId: evt.eventId,
          onBehalfOf: null,
          recordedBy: "domain:station_task_reply",
          delegationRef: null,
        });
        return { task: updated, reply, createdReply: true as const };
      });
      return okResult(outcome, [{ kind: "refresh_panel", scope: "projects" }]);
    } catch (err) {
      return stationFailure(err, "STATION_TASK_REPLY_FAILED");
    }
  }

  close(): void {
    this.storage.close();
  }
}

/**
 * Compile-time narrowed engine ports (`Pick<SuperfishEngine, ...>`).
 * `EngineForTools` is derived from the single-source-of-truth `ENGINE_FOR_TOOLS_METHODS` allowlist
 * and physically CANNOT access Human Gates (`freezeAvoid`, `setFlagshipBot`, `transferWriter`,
 * `takeoverWriter`, `setFunctionStatus`), destructive admin mutations, or global settings.
 * (`addProjectRoot` is exposed under 6-layer `project.root.bind` policy enforcement.)
 */
export const ENGINE_FOR_TOOLS_METHODS = [
  "addProjectRoot",
  "createStream",
  "enqueueAttentionNotification",
  "escalateQuestionTicket",
  "evaluatePolicy",
  "getBotDetail",
  "getFunctionDetail",
  "getKeyResultDelivery",
  "getKeyResultProposal",
  "getPatrolFollowup",
  "getProjectDetail",
  "getQuestionTicket",
  "getRoomMessage",
  "getRoomSteeringHopStats",
  "getSessionByHostId",
  "getSessionByUid",
  "isAnalystSessionId",
  "listAttentionItems",
  "listBots",
  "listGoalProposals",
  "listKeyResultDeliveries",
  "listKeyResultNudgeCandidates",
  "listKeyResultProposals",
  "listPatrolFollowups",
  "listProjectMemberships",
  "listRoomMessages",
  "listSessions",
  "markSessionAnalyst",
  "patrolProject",
  "postRoomMessage",
  "proposeEvolutionItem",
  "proposeGoalChange",
  "proposeKeyResult",
  "pullNextAnalysisBatch",
  "recordCorpusAccess",
  "recordFunctionOutcome",
  "recordToolSpoofAudit",
  "reportAnalysisBatch",
  "requestOutboundApproval",
  "resolveProjectIdByCwd",
  "respondPatrolFollowup",
  "searchFederated",
  "submitKeyResultDelivery",
  "updateStreamWeight",
  "upsertSession",
  "writeMemory",
] as const satisfies ReadonlyArray<keyof SuperfishEngine>;

export type EngineForTools = Pick<SuperfishEngine, (typeof ENGINE_FOR_TOOLS_METHODS)[number]>;

const ENGINE_FOR_TOOLS_METHOD_SET: ReadonlySet<string> = new Set(ENGINE_FOR_TOOLS_METHODS);

/**
 * Runtime privilege-isolation Proxy for `EngineForTools`.
 * Physically blocks accessing or invoking any `SuperfishEngine` method outside `ENGINE_FOR_TOOLS_METHODS`
 * (throws `ENGINE_SCOPE_VIOLATION`) so AI tools can never escape compile-time narrowing at runtime.
 */
export function createToolsEngineProxy(engine: SuperfishEngine): EngineForTools {
  return new Proxy(engine as unknown as Record<string, unknown>, {
    get(target, prop) {
      if (prop === Symbol.toStringTag) return "EngineForTools";
      if (typeof prop === "symbol") return undefined;
      if (prop === "then") return undefined;
      if (!ENGINE_FOR_TOOLS_METHOD_SET.has(prop)) {
        throw new Error(`ENGINE_SCOPE_VIOLATION: Method "${prop}" is forbidden on EngineForTools`);
      }
      const val = Reflect.get(target, prop, target);
      return typeof val === "function" ? val.bind(target) : val;
    },
    has(_target, prop) {
      return typeof prop === "string" && ENGINE_FOR_TOOLS_METHOD_SET.has(prop);
    },
    ownKeys() {
      return [...ENGINE_FOR_TOOLS_METHODS];
    },
    getOwnPropertyDescriptor(target, prop) {
      if (typeof prop !== "string" || !ENGINE_FOR_TOOLS_METHOD_SET.has(prop)) {
        return undefined;
      }
      const rawVal = Reflect.get(target, prop, target);
      return {
        configurable: true,
        enumerable: true,
        writable: false,
        value: typeof rawVal === "function" ? rawVal.bind(target) : rawVal,
      };
    },
    set(_target, prop) {
      throw new Error(`ENGINE_SCOPE_VIOLATION: Mutating "${String(prop)}" is forbidden on EngineForTools`);
    },
    deleteProperty(_target, prop) {
      throw new Error(`ENGINE_SCOPE_VIOLATION: Deleting "${String(prop)}" is forbidden on EngineForTools`);
    },
    defineProperty(_target, prop) {
      throw new Error(`ENGINE_SCOPE_VIOLATION: Defining "${String(prop)}" is forbidden on EngineForTools`);
    },
  }) as unknown as EngineForTools;
}

export type EngineForPanel = Pick<
  SuperfishEngine,
  | "getOverview"
  | "getHealth"
  | "runDoctor"
  | "getSetting"
  | "updateSettings"
  | "listBotsBrief"
  | "listProjects"
  | "getProjectDetail"
  | "createProject"
  | "updateProject"
  | "deleteProject"
  | "bindProjectRoot"
  | "addProjectRoot"
  | "removeProjectRoot"
  | "createStream"
  | "updateStreamLeader"
  | "setProjectGovernance"
  | "getKeyResult"
  | "listKeyResultProposals"
  | "getKeyResultProposal"
  | "proposeKeyResult"
  | "approveKeyResultProposal"
  | "rejectKeyResultProposal"
  | "createKeyResult"
  | "updateKeyResultDefinition"
  | "adoptLegacyKeyResult"
  | "submitKeyResultDelivery"
  | "acceptKeyResultDelivery"
  | "rejectKeyResultDelivery"
  | "withdrawKeyResultDelivery"
  | "retireKeyResult"
  | "reopenKeyResult"
  | "reverifyKeyResultDelivery"
  | "listKeyResultDeliveries"
  | "getKeyResultDelivery"
  | "listKeyResultNudgeCandidates"
  | "patrolProject"
  | "listPatrolFollowups"
  | "getPatrolFollowup"
  | "createPatrolFollowup"
  | "createPatrolFollowupsBatch"
  | "urgePatrolFollowup"
  | "closePatrolFollowup"
  | "nudgeKeyResult"
  | "createQuestionTicket"
  | "listQuestionTickets"
  | "getQuestionTicket"
  | "escalateQuestionTicket"
  | "resolveQuestionTicket"
  | "saveProjectGoal"
  | "readDocContent"
  | "updateStreamWeight"
  | "listSessions"
  | "listSessionsByBot"
  | "getSessionByUid"
  | "getSessionByHostId"
  | "waitForHostSessionRetirement"
  | "getHostSessionRetirement"
  | "flushHostRetirements"
  | "claimSessionToProject"
  | "unclaimSessionFromProject"
  | "switchSessionBot"
  | "listPresence"
  | "upsertPresence"
  | "createRoom"
  | "getRoomById"
  | "listRooms"
  | "postRoomMessage"
  | "listRoomMessages"
  | "listPendingRoomMessages"
  | "attachRoomSessionLinks"
  | "getRoomSteeringHopStats"
  | "getRoomMessage"
  | "updateRoomMessageDelivery"
  | "listProjectMemberships"
  | "findMembershipsBySessionUid"
  | "validateProjectRoleProvision"
  | "provisionProjectRole"
  | "assignProjectRole"
  | "bindMembershipSession"
  | "removeProjectMembership"
  | "listGoalProposals"
  | "getGoalProposal"
  | "proposeGoalChange"
  | "approveGoalProposal"
  | "rejectGoalProposal"
  | "listBots"
  | "getBotDetail"
  | "createBot"
  | "updateBotVersion"
  | "renameBot"
  | "freezeAvoid"
  | "setFlagshipBot"
  | "acquireBotWriter"
  | "transferWriter"
  | "takeoverWriter"
  | "releaseWriter"
  | "mountBotFunction"
  | "unmountBotFunction"
  | "listFunctions"
  | "getFunctionDetail"
  | "createFunction"
  | "importFunctionPackage"
  | "exportFunctionPackage"
  | "getFunctionRevision"
  | "createFunctionRevisionDraft"
  | "updateFunctionRevisionDraft"
  | "submitFunctionRevisionProposal"
  | "publishFunctionRevision"
  | "rollbackFunctionRevision"
  | "mergeFunctions"
  | "setFunctionStatus"
  | "recordFunctionOutcome"
  | "addFunctionCase"
  | "planDelegation"
  | "buildAvoidDraftFromMountedFunctions"
  | "writeMemory"
  | "listMemories"
  | "listBotSharedMemories"
  | "getMemoryDetail"
  | "setMemoryAiVisible"
  | "forgetMemory"
  | "searchFederated"
  | "resolveProvenance2Hop"
  | "listVaultDocs"
  | "getVaultDocDetail"
  | "setVaultDocAiVisible"
  | "listVaultBrokenLinks"
  | "ingestVaultBatch"
  | "listVaultImportBatches"
  | "rollbackImportBatch"
  | "createVaultDoc"
  | "updateVaultDocContent"
  | "moveVaultDoc"
  | "trashVaultDoc"
  | "listVaultTrash"
  | "restoreVaultTrash"
  | "purgeVaultTrash"
  | "listVaultTags"
  | "backfillVaultTags"
  | "linkMemories"
  | "buildMemoryLinksBatch"
  | "getDualBrainGraph"
  | "assembleInjectContext"
  | "evaluatePushCandidates"
  | "proposeEvolutionItem"
  | "preflightEvolutionProposal"
  | "getEvolutionProposal"
  | "getEvolutionInbox"
  | "listDistilledSignals"
  | "adoptEvolutionProposal"
  | "rejectEvolutionProposal"
  | "snoozeEvolutionProposal"
  | "delegateEvolutionProposalToAi"
  | "recordConversationCaseTag"
  | "decideHighRiskApproval"
  | "createDestructiveIntent"
  | "decideDestructiveIntent"
  | "listDestructiveIntents"
  | "getVaultCategoryVocabulary"
  | "getAnalysisOverview"
  | "pullNextAnalysisBatch"
  | "getAnalysisBatchOwner"
  | "markSessionAnalyst"
  | "reportAnalysisBatch"
  | "updateAnalysisBatchProgress"
  | "failAnalysisBatch"
  | "reapStaleAnalysisBatches"
  | "interruptRunningBatchesOnDispose"
  | "enqueueAiTask"
  | "listAiTasks"
  | "unparkAiTask"
  | "listExecutors"
  | "getExecutor"
  | "upsertExecutor"
  | "recordExecutorProbe"
  | "deleteExecutor"
  | "listRuntimeNodes"
  | "getRuntimeNode"
  | "createRuntimeNode"
  | "updateRuntimeNode"
  | "recordRuntimeNodeProbe"
  | "deleteRuntimeNode"
  | "setMembershipRuntimeNode"
  | "getMembershipRuntimeNode"
  | "countActiveMembershipsForRuntimeNode"
  | "findStationTaskByRoomMembership"
  | "createStationTaskIfAbsent"
  | "getStationTask"
  | "listStationTasks"
  | "listActiveStationTasks"
  | "updateStationTaskState"
  | "completeStationTaskWithReply"
  | "listPolicies"
  | "createPolicy"
  | "revokePolicy"
  | "evaluatePolicy"
  | "requestOutboundApproval"
  | "approveOutboundRequest"
  | "verifyOutboundApproval"
  | "enqueueAttentionNotification"
  | "getAttentionItem"
  | "listAttentionItems"
  | "markAttentionDelivered"
  | "ackAttentionItem"
  | "dismissAttentionItem"
  | "listAudits"
  | "listBudgets"
  | "setBudgetLimit"
  | "listDeciders"
  | "upsertDecider"
  | "deleteDecider"
  | "notifyCorpusMutated"
  | "getStorageGenerations"
  | "getAnalystSessionKeySet"
  | "getTombstoneKeySet"
  | "runBackup"
  | "listBackups"
  | "applyFlagshipPreset"
  | "getCorpusTieringConfig"
  | "updateCorpusTieringConfig"
  | "searchCorpusCascade"
  | "readCorpusSegmentWithContext"
  | "getCorpusStorageStats"
  | "listCorpusVolumes"
  | "checkCorpusFtsIntegrity"
  | "listCorpusSourceWatermarks"
  | "isCorpusSessionTombstoned"
  | "isAnalystSessionId"
  | "resolveProjectIdByCwd"
  | "recordCorpusAccess"
  | "listCorpusAccessLogs"
  | "createIngestToken"
  | "listIngestTokens"
  | "revokeIngestToken"
  | "verifyIngestToken"
  | "upsertAdapterState"
  | "listAdapterStates"
  | "getStorageLocations"
  | "preflightStorageRelocation"
  | "startStorageRelocation"
  | "getStorageRelocationJob"
  | "getActiveStorageRelocationJob"
  | "listStorageRelocationJobs"
  | "waitForStorageRelocation"
  | "reconcileManagedStorage"
  | "listMissingVaultDocs"
  | "restoreMissingVaultDoc"
  | "confirmDeleteMissingVaultDoc"
  | "rebindMissingVaultRoot"
>;

export type EngineForRuntime = Pick<
  SuperfishEngine,
  | "getOverview"
  | "getHealth"
  | "getSetting"
  | "getProjectDetail"
  | "listProjectMemberships"
  | "findMembershipsBySessionUid"
  | "validateProjectRoleProvision"
  | "provisionProjectRole"
  | "assignProjectRole"
  | "bindMembershipSession"
  | "retireRoleSessionIfUnbound"
  | "waitForHostSessionRetirement"
  | "getHostSessionRetirement"
  | "flushHostRetirements"
  | "rollbackStreamProvision"
  | "rollbackProjectProvision"
  | "renameBot"
  | "createProject"
  | "createStream"
  | "updateStreamLeader"
  | "setProjectGovernance"
  | "getBotDetail"
  | "listBots"
  | "listGoalProposals"
  | "getGoalProposal"
  | "getSessionByHostId"
  | "getSessionByUid"
  | "getHostSessionIdByUid"
  | "markSessionHostFlags"
  | "createQuestionTicket"
  | "getQuestionTicket"
  | "escalateQuestionTicket"
  | "resolveQuestionTicket"
  | "upsertSession"
  | "getRoomById"
  | "listRoomMessages"
  | "getRoomSteeringHopStats"
  | "getRoomMessage"
  | "postRoomMessage"
  | "updateRoomMessageDelivery"
  | "syncTimelineTree"
  | "removeTimelineTree"
  | "upsertPresence"
  | "checkSessionWriteScope"
  | "recordDiskEvidence"
  | "listPublishedFunctionsForSkills"
  | "getFunctionDetail"
  | "acquireBotWriter"
  | "listSessionsByBot"
  | "listBotSharedMemories"
  | "searchFederated"
  | "assembleInjectContext"
  | "isAnalystSessionId"
  | "resolveProjectIdByCwd"
  | "notifyCorpusMutated"
  | "getStorageGenerations"
  | "getAnalystSessionKeySet"
  | "getTombstoneKeySet"
  | "markSessionAnalyst"
  | "listRuntimeNodes"
  | "getRuntimeNode"
  | "createRuntimeNode"
  | "updateRuntimeNode"
  | "recordRuntimeNodeProbe"
  | "cacheRuntimeNodeWorkerState"
  | "deleteRuntimeNode"
  | "setMembershipRuntimeNode"
  | "getMembershipRuntimeNode"
  | "countActiveMembershipsForRuntimeNode"
  | "findStationTaskByRoomMembership"
  | "createStationTaskIfAbsent"
  | "getStationTask"
  | "listStationTasks"
  | "listActiveStationTasks"
  | "updateStationTaskState"
  | "completeStationTaskWithReply"
>;

export type EngineForWorker = Pick<
  SuperfishEngine,
  | "getOverview"
  | "getHealth"
  | "getSetting"
  | "listFunctions"
  | "getFunctionDetail"
  | "createFunctionRevisionDraft"
  | "submitFunctionRevisionProposal"
  | "listMemories"
  | "linkMemories"
  | "listDeciders"
  | "recordDeciderCall"
  | "leaseNextAiTask"
  | "completeAiTask"
  | "parkAiTask"
  | "proposeEvolutionItem"
  | "finalizeAiDelegatedAdmission"
  | "getVaultCategoryVocabulary"
  | "getAnalysisOverview"
  | "updateAnalysisBatchProgress"
  | "reportAnalysisBatch"
  | "failAnalysisBatch"
  | "reapStaleAnalysisBatches"
  | "interruptRunningBatchesOnDispose"
>;
