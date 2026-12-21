/**
 * Owner-scoped Companion request-attempt ledger and model-run accounting contracts.
 *
 * This is deliberately a metadata-only ledger. It never stores prompts, message bodies, model
 * responses, reasoning text, tool arguments, credentials or raw provider errors. `inputDigest`
 * is the caller's lowercase SHA-256 hash of the request body; the original body stays outside
 * this module. `errorCode` and `reasonCode` are closed safe-code whitelists.
 *
 * State machine (the storage triggers enforce the same edges):
 *   requested -> sent -> receiving -> final
 *   requested | sent | receiving -> cancelled | interrupted
 *   sent | receiving -> unknown
 *   requested -> failed (stale-before-send recovery only)
 *
 * Terminal rows are immutable. Only `final` (with both assistantMessageId and turnId) is a
 * user-visible success. A `ModelRun` is accounting evidence only and never promotes an attempt.
 */

export const COMPANION_ATTEMPT_STATES = Object.freeze([
  "requested",
  "sent",
  "receiving",
  "final",
  "cancelled",
  "failed",
  "interrupted",
  "unknown",
] as const);
export type CompanionAttemptState = (typeof COMPANION_ATTEMPT_STATES)[number];

export const COMPANION_ATTEMPT_TERMINAL_STATES = Object.freeze([
  "final",
  "cancelled",
  "failed",
  "interrupted",
  "unknown",
] as const);
export type CompanionAttemptTerminalState = (typeof COMPANION_ATTEMPT_TERMINAL_STATES)[number];

/** Closed first-phase surface/delivery whitelists, aligned with the existing Companion context. */
export const COMPANION_ATTEMPT_SURFACES = Object.freeze(["home", "desktop-pet"] as const);
export type CompanionAttemptSurface = (typeof COMPANION_ATTEMPT_SURFACES)[number];
export const COMPANION_ATTEMPT_DELIVERIES = Object.freeze(["home", "desktop-pet"] as const);
export type CompanionAttemptDelivery = (typeof COMPANION_ATTEMPT_DELIVERIES)[number];

/** Finish reasons currently emitted by the DSH LLM runtime. No free-form provider text. */
export const COMPANION_ATTEMPT_FINISH_KINDS = Object.freeze([
  "stop",
  "tool-calls",
  "max-tokens",
  "aborted",
  "error",
] as const);
export type CompanionAttemptFinishKind = (typeof COMPANION_ATTEMPT_FINISH_KINDS)[number];

export const COMPANION_MODEL_ENGINES = Object.freeze(["direct", "native"] as const);
export type CompanionModelEngine = (typeof COMPANION_MODEL_ENGINES)[number];

export const COMPANION_MODEL_FALLBACK_KINDS = Object.freeze(["none", "local"] as const);
export type CompanionModelFallbackKind = (typeof COMPANION_MODEL_FALLBACK_KINDS)[number];

/**
 * Safe terminal reasons. Explicit cancellation/retry evidence can only carry one of these codes,
 * never a raw provider exception or user text. Stored in the attempt's `error_code` column (the
 * public view exposes it as `errorCode`; cancellation reason is the same safe terminal code).
 */
export const COMPANION_ATTEMPT_REASON_CODES = Object.freeze([
  "owner_cancelled",
  "owner_interrupted",
  "session_closed",
  "client_disconnected",
  "send_outcome_unknown",
  "lease_expired",
  "requested_expired",
  "result_missing",
  "provider_error",
  "provider_timeout",
  "transport_error",
  "provider_aborted",
] as const);
export type CompanionAttemptReasonCode = (typeof COMPANION_ATTEMPT_REASON_CODES)[number];

export const COMPANION_ATTEMPT_LIMITS = Object.freeze({
  maxIdLength: 128,
  maxRequestIdLength: 128,
  maxThreadIdLength: 128,
  maxMessageIdLength: 256,
  maxTurnIdLength: 256,
  maxOwnerIdLength: 128,
  maxRouteFieldLength: 512,
  maxLeaseMs: 86_400_000,
  maxStaleMs: 604_800_000,
  maxPageSize: 500,
  defaultPageSize: 100,
  defaultLeaseMs: 120_000,
  defaultRequestedStaleMs: 30_000,
  defaultSentStaleMs: 120_000,
} as const);

export interface CompanionAttemptRouteMeta {
  readonly engine: CompanionModelEngine;
  readonly providerRoute: string;
  readonly modelRef: string;
  readonly fallbackKind?: CompanionModelFallbackKind | null;
}

/**
 * Safe projection returned by get/getByRequestId/list/begin. It intentionally omits
 * `inputDigest` and every column that could carry prompt/body/credential material.
 */
export interface CompanionAttemptView {
  readonly id: string;
  readonly ownerId: string;
  readonly requestId: string;
  readonly threadId: string;
  readonly previousMessageId: string | null;
  readonly surface: CompanionAttemptSurface;
  readonly delivery: CompanionAttemptDelivery | null;
  readonly state: CompanionAttemptState;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly sentAt: string | null;
  readonly finishedAt: string | null;
  readonly leaseExpiresAt: string | null;
  readonly assistantMessageId: string | null;
  readonly turnId: string | null;
  readonly finishKind: CompanionAttemptFinishKind | null;
  readonly errorCode: CompanionAttemptReasonCode | null;
  readonly parentAttemptId: string | null;
  readonly routeMeta: CompanionAttemptRouteMeta | null;
  readonly version: number;
}

export interface BeginCompanionAttemptInput {
  readonly ownerId: string;
  /** Client-generated idempotency key, unique within the owner. */
  readonly requestId: string;
  readonly threadId: string;
  readonly previousMessageId?: string | null;
  readonly surface: CompanionAttemptSurface;
  readonly delivery?: CompanionAttemptDelivery | null;
  /** Lowercase SHA-256 hex of the request payload; never the payload itself. */
  readonly inputDigest: string;
  readonly now?: string;
}

export interface BeginCompanionAttemptResult {
  readonly attempt: CompanionAttemptView;
  /** True only for the call that inserted the row; concurrent replays get false. */
  readonly created: boolean;
}

export interface MarkCompanionAttemptSentInput {
  readonly now?: string;
  readonly leaseMs?: number;
  readonly routeMeta?: CompanionAttemptRouteMeta;
}

export interface MarkCompanionAttemptReceivingInput {
  readonly now?: string;
}

/** Nullable non-negative integer counters. Unknown/omitted is stored as NULL, never coerced to 0. */
export interface CompanionAttemptUsage {
  readonly inputTokens?: number | null;
  readonly outputTokens?: number | null;
  readonly cacheReadTokens?: number | null;
  readonly cacheWriteTokens?: number | null;
  readonly reasoningTokens?: number | null;
}

export interface FinalizeCompanionAttemptInput {
  readonly assistantMessageId: string;
  readonly turnId: string;
  readonly finishKind: CompanionAttemptFinishKind;
  readonly usage?: CompanionAttemptUsage;
  readonly now?: string;
}

export interface CompanionAttemptReasonInput {
  readonly reasonCode: CompanionAttemptReasonCode;
  readonly now?: string;
}

export interface RecoverStaleCompanionAttemptsInput {
  readonly now: string;
  readonly requestedStaleMs?: number;
  readonly sentStaleMs?: number;
}

export interface CompanionAttemptRecovery {
  readonly attemptId: string;
  readonly previousState: "requested" | "sent" | "receiving";
  readonly state: "failed" | "unknown";
  readonly errorCode: "requested_expired" | "lease_expired";
}

export interface RecoverStaleCompanionAttemptsResult {
  readonly recovered: readonly CompanionAttemptRecovery[];
  readonly recoveredIds: readonly string[];
}

export interface ExplicitRetryCompanionAttemptInput {
  readonly ownerId: string;
  readonly newRequestId: string;
  readonly now?: string;
}

export interface CompanionAttemptListOptions {
  readonly state?: CompanionAttemptState;
  readonly threadId?: string;
  readonly limit?: number;
  readonly offset?: number;
}

/**
 * Accounting input for one attempt's single model run. Missing/undefined/`null` token counters
 * all mean unknown; real zero is preserved. Engine/route fields are required by this input even
 * though a row first created by `finalize({usage})` may carry NULL route fields until this call
 * enriches them. Replaying the same payload is idempotent; a different non-null value conflicts.
 */
export interface RecordCompanionModelRunInput {
  readonly attemptId: string;
  readonly engine: CompanionModelEngine;
  readonly providerRoute: string;
  readonly modelRef: string;
  /** Defaults to the attempt's sentAt. */
  readonly startedAt?: string;
  /** Defaults to the effective `now`. */
  readonly endedAt?: string;
  readonly firstTokenAt?: string | null;
  /** Defaults to the attempt's finishKind when it is already final. */
  readonly finishKind?: CompanionAttemptFinishKind;
  readonly inputTokens?: number | null;
  readonly outputTokens?: number | null;
  readonly cacheReadTokens?: number | null;
  readonly cacheWriteTokens?: number | null;
  readonly reasoningTokens?: number | null;
  readonly durationMs?: number | null;
  readonly firstTokenMs?: number | null;
  readonly toolCallCount?: number | null;
  readonly fallbackKind?: CompanionModelFallbackKind | null;
  readonly errorCode?: CompanionAttemptReasonCode | null;
  readonly now?: string;
}

export interface CompanionModelRunView {
  readonly attemptId: string;
  readonly ownerId: string;
  readonly engine: CompanionModelEngine | null;
  readonly providerRoute: string | null;
  readonly modelRef: string | null;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly firstTokenAt: string | null;
  readonly finishKind: CompanionAttemptFinishKind;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly cacheReadTokens: number | null;
  readonly cacheWriteTokens: number | null;
  readonly reasoningTokens: number | null;
  readonly durationMs: number | null;
  readonly firstTokenMs: number | null;
  readonly toolCallCount: number | null;
  readonly fallbackKind: CompanionModelFallbackKind | null;
  readonly errorCode: CompanionAttemptReasonCode | null;
  readonly version: number;
}

export type CompanionAttemptErrorCode =
  | "ATTEMPT_INVALID"
  | "ATTEMPT_FORBIDDEN"
  | "ATTEMPT_NOT_FOUND"
  | "REQUEST_CONFLICT"
  | "INVALID_STATE"
  | "ATTEMPT_CONFLICT"
  | "MODEL_RUN_CONFLICT"
  | "ATTEMPT_STORAGE_FAILED";

export class CompanionAttemptError extends Error {
  readonly code: CompanionAttemptErrorCode;
  readonly detail?: Readonly<Record<string, unknown>>;

  constructor(
    code: CompanionAttemptErrorCode,
    message: string,
    detail?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
    this.name = "CompanionAttemptError";
    this.code = code;
    this.detail = detail;
  }
}

/** The single success predicate. ModelRun/usage evidence can never satisfy it. */
export function isCompanionAttemptSuccessful(attempt: CompanionAttemptView): boolean {
  return attempt.state === "final" && attempt.assistantMessageId !== null && attempt.turnId !== null;
}

