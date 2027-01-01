/**
 * Phase 0 v1 frozen contract — Orchestration, Placement, Leases & Honest Delivery (WP4).
 *
 * Sources:
 * - `01` §5.2: `runtimeKind` four effective kinds, `sf_placement_configs` DDL (`target_kind`,
 *   `runtime_kind` column CHECK incl. `'inherit'`, `lock_mode`, `credential_owner`) and the
 *   six-level Placement inheritance chain in priority order.
 * - `01` §1.9: process/lease three-state liveness (`alive`/`dead`/`unknown`) and four unknown
 *   reasons; dual-condition lease takeover; global `fencingEpoch` and membership `bindingEpoch`;
 *   recovery `review_state` `indeterminate_review` / `abandoned_quarantined`. Cross-checked against
 *   `p0-lease` `lease-fencing-epoch.sql.draft` and `avatar-service.ts` (`reviewState` union).
 * - `01` §1.13 + `p0-delivery` `steering-dispatcher.ts` and `m1-delegations-store.ts`:
 *   `DeliveryStage` (`queued`/`host_queued`/`processing`/`acknowledged`), `DELIVERY_STAGE_HINTS`,
 *   `sf_delivery_claims.state` CHECK (`claimed`/`running`/`accepted`/`delivered`/`failed`),
 *   `wakeBlockReason` and `canRetryWake` honest wake-block fields.
 * - `01` §5.6: `EvidenceTier` (`verified_local`/`verified_remote_sha`/`reported`).
 *
 * Purity: zero runtime imports (`import(...)` used only in type positions), pure types and pure functions.
 */

export const CONTRACT_ORCHESTRATION_SCHEMA_VERSION = 1 as const;

/** Six-level Placement inheritance chain from highest to lowest priority (`01` §5.2 (2)). */
export const PLACEMENT_LAYERS = [
  "task_override",
  "session",
  "membership",
  "stream",
  "bot_preference",
  "system_default",
] as const;
export type PlacementLayer = (typeof PLACEMENT_LAYERS)[number];

/** `sf_placement_configs.target_kind` CHECK (5 persisted rows; `task_override` lives on Invocation rows). */
export const PLACEMENT_TARGET_KINDS = [
  "session",
  "membership",
  "stream",
  "bot_preference",
  "system_default",
] as const;
export type PlacementTargetKind = (typeof PLACEMENT_TARGET_KINDS)[number];

/** Effective `runtimeKind` closed set (`01` §5.2 (1) bullet order, 4 executable runtimes). */
export const RUNTIME_KINDS = [
  "local_dsh",
  "remote_dsh_worker",
  "external_subagent",
  "external_cli",
] as const;
export type RuntimeKind = (typeof RUNTIME_KINDS)[number];

/** `sf_placement_configs.runtime_kind` column CHECK closed set (5 values, DDL order incl. `'inherit'`). */
export const PLACEMENT_RUNTIME_KIND_COLUMN_VALUES = [
  "inherit",
  "local_dsh",
  "remote_dsh_worker",
  "external_subagent",
  "external_cli",
] as const;
export type PlacementRuntimeKindColumnValue = (typeof PLACEMENT_RUNTIME_KIND_COLUMN_VALUES)[number];

export const PLACEMENT_LOCK_MODES = ["inherit", "keep", "fixed"] as const;
export type PlacementLockMode = (typeof PLACEMENT_LOCK_MODES)[number];

export const PLACEMENT_CREDENTIAL_OWNERS = ["target_device", "central_bridge"] as const;
export type PlacementCredentialOwner = (typeof PLACEMENT_CREDENTIAL_OWNERS)[number];

/** Process/lease liveness three states (`01` §1.9 item 1 and Mandate lease tri-state). */
export const LEASE_LIVENESS_STATES = ["alive", "dead", "unknown"] as const;
export type LeaseLivenessState = (typeof LEASE_LIVENESS_STATES)[number];
export type ProcessLivenessState = LeaseLivenessState;
export const PROCESS_LIVENESS_STATES = LEASE_LIVENESS_STATES;

/** Closed set of `unknown` reasons (`01` §1.9 line 267 and `avatar-worker-v2.mjs`). */
export const PROCESS_UNKNOWN_REASONS = ["timeout", "query_error", "bad_pid", "parse_error"] as const;
export type ProcessUnknownReason = (typeof PROCESS_UNKNOWN_REASONS)[number];

/**
 * Recovery `review_state` column closed set (`lease-fencing-epoch.sql.draft` and
 * `avatar-service.ts` `reviewState: "indeterminate_review" | "abandoned_quarantined"`).
 * Note: while in review, base `sf_avatar_jobs.status` stays `'indeterminate'` (`0023` DDL terminal set).
 */
export const LEASE_REVIEW_STATES = ["indeterminate_review", "abandoned_quarantined"] as const;
export type LeaseReviewState = (typeof LEASE_REVIEW_STATES)[number];
export const LEASE_RECOVERY_REVIEW_STATES = LEASE_REVIEW_STATES;

/** Honest delivery progression stages (`p0-delivery` `DeliveryStage`, `01` §1.13 item 4). */
export const DELIVERY_STAGES = ["queued", "host_queued", "processing", "acknowledged"] as const;
export type DeliveryStage = (typeof DELIVERY_STAGES)[number];

/** `sf_delivery_claims.state` CHECK closed set (`01` §1.13, `0001_sf_delivery_claims.sql.draft`, store type). */
export const DELIVERY_CLAIM_STATES = ["claimed", "running", "accepted", "delivered", "failed"] as const;
export type DeliveryClaimState = (typeof DELIVERY_CLAIM_STATES)[number];

/** `EvidenceTier` closed set (`01` §5.6 (2) machine-fact evidence tiers). */
export const EVIDENCE_TIERS = ["verified_local", "verified_remote_sha", "reported"] as const;
export type EvidenceTier = (typeof EVIDENCE_TIERS)[number];

/** Known `describeWakeBlockReason` pre-check codes; open string codes remain allowed at runtime. */
export const KNOWN_WAKE_BLOCK_CODES = [
  "SESSION_ARCHIVED",
  "SESSION_NOT_FOUND",
  "NO_MODEL",
  "MODEL_UNAVAILABLE",
  "SESSION_CONTROLLER_UNAVAILABLE",
  "PROMPT_TIMEOUT",
] as const;
export type KnownWakeBlockCode = (typeof KNOWN_WAKE_BLOCK_CODES)[number];

/** Exact Chinese hints shared with `DELIVERY_STAGE_HINTS` in `steering-dispatcher.ts` (`01` §1.13 line 332). */
export const DELIVERY_STAGE_HINTS_ZH: Readonly<Record<DeliveryStage, string>> = Object.freeze({
  queued: "已写入投递队列",
  host_queued: "已递交宿主会话队列",
  processing: "对方已开始处理",
  acknowledged: "已回执",
});

export const ORCHESTRATION_API_PREFIX = "/orchestration" as const;
export const PLACEMENTS_API_PREFIX = "/placements" as const;
export const EXEC_API_PREFIX = "/exec" as const;

export interface ModelRefDto {
  readonly provider: string;
  readonly model: string;
  readonly reasoningEffort?: string;
}

/** `sf_placement_configs` row DTO (`01` §5.2 DDL). */
export interface PlacementConfigDto {
  readonly placementId: string;
  readonly targetKind: PlacementTargetKind;
  readonly targetId: string;
  readonly bindingEpoch: number;
  readonly nodeId: string | null;
  readonly runtimeKind: PlacementRuntimeKindColumnValue | null;
  readonly providerName: string | null;
  readonly agentPreset: string | null;
  readonly modelProvider: string | null;
  readonly modelName: string | null;
  readonly reasoningEffort: string | null;
  readonly lockMode: PlacementLockMode;
  readonly credentialOwner: PlacementCredentialOwner;
  readonly policyVersion: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** Effective placement (`01` §5.2 line 982 `effective` payload; `modelRef` also exposed as `modelRef`). */
export interface EffectivePlacementDto {
  readonly nodeId: string;
  readonly runtimeKind: RuntimeKind;
  readonly providerName?: string;
  readonly agentPreset?: string;
  readonly modelRef?: ModelRefDto | null;
  readonly credentialOwner: PlacementCredentialOwner;
}

/** Return structure of `resolveEffectivePlacement(query)` (`01` §5.2 line 982). */
export interface EffectivePlacementResolutionDto {
  readonly effective: EffectivePlacementDto;
  readonly sources: Readonly<Record<string, PlacementLayer>>;
  readonly lockedFields: readonly string[];
  readonly chain: readonly PlacementLayer[];
  readonly valid: boolean;
  readonly conflicts: readonly string[];
}

export type ProcessLivenessObservationDto =
  | {
      readonly state: "alive";
      readonly startTimeMs?: number;
      readonly commandLine?: string;
      readonly pid?: number;
      readonly executablePath?: string;
    }
  | { readonly state: "dead" }
  | { readonly state: "unknown"; readonly reason: ProcessUnknownReason };

/** Fence fields carried by claims/attempts (`01` §1.9 item 3, §5.7 (4)). */
export interface LeaseFenceContextDto {
  readonly fencingEpoch: number;
  readonly bindingEpoch: number;
  readonly fenceToken?: number;
  readonly assignmentRevision?: number;
}

export interface LeaseRecordViewDto {
  readonly state: string;
  readonly heartbeatAt: string;
  readonly ttlMs: number;
  readonly ownerPid?: number | null;
  readonly childPid?: number | null;
  readonly fencingEpoch: number;
  readonly bindingEpoch?: number;
  readonly epoch?: number;
}

export interface JobReviewStateViewDto {
  readonly jobId: string;
  readonly reviewState: LeaseReviewState | null;
  readonly reviewEnteredAt: string | null;
}

/** Structured wake-block reason; `message` is the exact human string carried as `wakeBlockReason` on receipts. */
export interface WakeBlockReasonDto {
  /** Open error code (known codes in `KNOWN_WAKE_BLOCK_CODES`, dispatcher may emit others). */
  readonly code: string;
  /** Human-readable Chinese explanation (`wakeBlockReason` field value). */
  readonly message: string;
  /** Whether the caller may explicitly retry wake after fixing the blocking condition. */
  readonly canRetryWake: boolean;
  readonly detail?: string | null;
}

/** Receipt view structurally aligned with `HonestTargetDispatchReceipt` in `p0-delivery`. */
export interface HonestDeliveryReceiptViewDto {
  readonly deliveryStage?: DeliveryStage;
  readonly deliveryStageHint?: string;
  readonly deduplicated?: boolean;
  readonly claimKey?: string;
  readonly claimState?: DeliveryClaimState;
  readonly wakeBlockReason?: string;
  readonly canRetryWake?: boolean;
  readonly structuredWakeBlock?: WakeBlockReasonDto;
}

/** `sf_delivery_claims` row DTO (camelCase of `.sql.draft` columns). */
export interface DeliveryClaimRowDto {
  readonly claimKey: string;
  readonly targetSessionUid: string;
  readonly hostRequestId: string;
  readonly state: DeliveryClaimState;
  readonly leaseExpiresAt: string;
  readonly attemptCount: number;
  readonly lastError: string | null;
  readonly alreadyDeliveredViaPrompt: boolean;
  readonly roomMessageId: string | null;
  readonly membershipId: string | null;
  readonly acceptedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

function inClosedSet<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (values as readonly string[]).includes(value);
}

export function isPlacementLayer(value: unknown): value is PlacementLayer {
  return inClosedSet(PLACEMENT_LAYERS, value);
}

export function isRuntimeKind(value: unknown): value is RuntimeKind {
  return inClosedSet(RUNTIME_KINDS, value);
}

export function isLeaseLivenessState(value: unknown): value is LeaseLivenessState {
  return inClosedSet(LEASE_LIVENESS_STATES, value);
}

export function isProcessUnknownReason(value: unknown): value is ProcessUnknownReason {
  return inClosedSet(PROCESS_UNKNOWN_REASONS, value);
}

export function isLeaseReviewState(value: unknown): value is LeaseReviewState {
  return inClosedSet(LEASE_REVIEW_STATES, value);
}

export function isDeliveryStage(value: unknown): value is DeliveryStage {
  return inClosedSet(DELIVERY_STAGES, value);
}

export function isDeliveryClaimState(value: unknown): value is DeliveryClaimState {
  return inClosedSet(DELIVERY_CLAIM_STATES, value);
}

/**
 * Pure evidence -> honest stage mapping identical to `resolveHonestDeliveryStage` in
 * `p0-delivery/src/app/steering-dispatcher.ts`:
 * - no host admission -> `queued`;
 * - host admission alone -> `host_queued` (NEVER `acknowledged`);
 * - consumed turn event -> `processing`;
 * - completed run stage or `delivered` host/receipt status -> `acknowledged`.
 */
export function resolveHonestDeliveryStage(evidence: {
  readonly hostAccepted: boolean;
  readonly hostStatus?: string;
  readonly runStage?: "accepted" | "consumed" | "completed" | "error";
  readonly receiptStatus?: string;
}): DeliveryStage {
  if (!evidence.hostAccepted) return "queued";
  if (
    evidence.runStage === "completed"
    || evidence.receiptStatus === "delivered"
    || evidence.hostStatus === "delivered"
  ) {
    return "acknowledged";
  }
  if (evidence.runStage === "consumed") return "processing";
  return "host_queued";
}

/**
 * Deterministic room claim key matching `p0-delivery` `buildRoomDeliveryClaimKey`:
 * `room:<roomMessageId>:<targetSessionUid>` (passed to host `promptSession` as `requestId`).
 * Cross-doc note reported to PM: `01` §1.13 comment text mentions `<membershipId>` while the actual
 * `p0-delivery` code, `.sql.draft` header and session-grain semantics use `targetSessionUid`.
 */
export function buildRoomDeliveryClaimKey(roomMessageId: string, targetSessionUid: string): string {
  return `room:${roomMessageId}:${targetSessionUid}`;
}

export interface LeaseTakeoverDecisionDto {
  readonly allowed: boolean;
  readonly reasonCode?: "REMOTE_SESSION_BUSY" | "WORKER_LEASE_IDENTITY_UNKNOWN" | "LEASE_TTL_NOT_EXPIRED";
}

/**
 * Pure mirror of lease takeover dual-condition rule (`01` §1.9 item 2):
 * - any tracked process `alive` -> refuse (`REMOTE_SESSION_BUSY`), regardless of heartbeat age;
 * - any tracked process `unknown` (or missing liveness evidence for an existing pid) -> fail-closed
 *   (`WORKER_LEASE_IDENTITY_UNKNOWN`);
 * - only when all tracked processes are `dead` AND `heartbeatAgeMs >= ttlMs` -> allow takeover.
 */
export function evaluateLeaseTakeoverByLiveness(input: {
  readonly ownerLiveness: LeaseLivenessState;
  readonly childLiveness: LeaseLivenessState | null;
  readonly heartbeatAgeMs: number;
  readonly ttlMs: number;
}): LeaseTakeoverDecisionDto {
  const states: LeaseLivenessState[] = input.childLiveness === null
    ? [input.ownerLiveness]
    : [input.ownerLiveness, input.childLiveness];
  for (const s of states) {
    if (!isLeaseLivenessState(s) || s === "unknown") {
      return { allowed: false, reasonCode: "WORKER_LEASE_IDENTITY_UNKNOWN" };
    }
  }
  if (states.some((s) => s === "alive")) {
    return { allowed: false, reasonCode: "REMOTE_SESSION_BUSY" };
  }
  if (!Number.isFinite(input.heartbeatAgeMs) || input.heartbeatAgeMs < input.ttlMs) {
    return { allowed: false, reasonCode: "LEASE_TTL_NOT_EXPIRED" };
  }
  return { allowed: true };
}
