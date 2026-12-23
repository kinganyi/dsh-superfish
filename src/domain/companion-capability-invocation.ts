/**
 * Companion capability invocation audit contracts (control database, migration 0032 / v47;
 * migration 0033 / v48 adds the `OWNER_CONFIRMED` execution marker to the append-only guard).
 *
 * These records are host-internal audit events for the read-only capability Gateway. They never
 * contain output bodies, raw arguments, scope, tokens or handler error text: only closed outcomes /
 * reason codes, config version, timestamps/duration, fixed SHA-256 digests and a bounded byte count.
 */

export const COMPANION_CAPABILITY_INVOCATION_OUTCOMES = Object.freeze([
  "started",
  "executed",
  "denied",
  "approval_required",
  "error",
  "budget_exceeded",
] as const);
export type CompanionCapabilityInvocationOutcome =
  (typeof COMPANION_CAPABILITY_INVOCATION_OUTCOMES)[number];

/**
 * Closed reason-code whitelist. Policy codes come from the registry resolver; the remaining codes
 * are produced only by the host Gateway after its own safety / budget / output checks.
 */
export const COMPANION_CAPABILITY_INVOCATION_REASON_CODES = Object.freeze([
  "AUTO_ALLOWED",
  /**
   * Explicit owner-confirmed host-Gateway execution of a safe read-only capability. Written on the
   * `started` and `executed` rows of an owner-confirmed attempt; never produced by `execute()`.
   */
  "OWNER_CONFIRMED",
  /**
   * Explicit single-use owner-grant host-Gateway execution (`executeWithOwnerGrant`). Written on
   * the `started` and `executed` rows of that channel only; never produced by `execute()` or
   * `executeOwnerConfirmed()`.
   */
  "OWNER_GRANT",
  /** Fixed grant-rejection reason codes (denied rows only; never execution provenance). */
  "OWNER_GRANT_NOT_FOUND",
  "OWNER_GRANT_EXPIRED",
  "OWNER_GRANT_ALREADY_CONSUMED",
  "OWNER_GRANT_BINDING_MISMATCH",
  "OWNER_CONFIRM_REQUIRED",
  "CAPABILITY_NOT_ENABLED",
  "DISABLED",
  "EXPIRED",
  "SCOPE_DENIED",
  "BUDGET_EXCEEDED",
  "UNSUPPORTED_CAPABILITY",
  "HANDLER_NOT_FOUND",
  "HANDLER_ERROR",
  "OUTPUT_INVALID",
  "OUTPUT_TOO_LARGE",
] as const);
export type CompanionCapabilityInvocationReasonCode =
  (typeof COMPANION_CAPABILITY_INVOCATION_REASON_CODES)[number];

export const COMPANION_CAPABILITY_INVOCATION_LIMITS = Object.freeze({
  maxOutputBytes: 4096,
  maxPageSize: 200,
  maxDurationMs: 3_600_000,
  idMaxChars: 128,
  reasonCodeMaxChars: 64,
} as const);

export interface CompanionCapabilityInvocationRecord {
  readonly seq: number;
  readonly id: string;
  readonly attemptId: string;
  readonly capabilityId: string;
  readonly configVersion: number;
  readonly outcome: CompanionCapabilityInvocationOutcome;
  readonly reasonCode: CompanionCapabilityInvocationReasonCode;
  readonly startedAt: string;
  readonly endedAt: string | null;
  readonly durationMs: number | null;
  readonly argsDigest: string;
  readonly resultDigest: string | null;
  readonly resultBytes: number | null;
}

/** Input for the host-internal invocation store. `id` and owner are always store-derived. */
export interface AppendCompanionCapabilityInvocationInput {
  readonly attemptId?: string;
  readonly capabilityId: string;
  readonly configVersion: number;
  readonly outcome: CompanionCapabilityInvocationOutcome;
  readonly reasonCode: CompanionCapabilityInvocationReasonCode;
  readonly startedAt: string;
  readonly endedAt?: string | null;
  readonly durationMs?: number | null;
  readonly argsDigest: string;
  readonly resultDigest?: string | null;
  readonly resultBytes?: number | null;
}

export function isCompanionCapabilityInvocationOutcome(
  value: unknown,
): value is CompanionCapabilityInvocationOutcome {
  return typeof value === "string"
    && (COMPANION_CAPABILITY_INVOCATION_OUTCOMES as readonly string[]).includes(value);
}

export function isCompanionCapabilityInvocationReasonCode(
  value: unknown,
): value is CompanionCapabilityInvocationReasonCode {
  return typeof value === "string"
    && (COMPANION_CAPABILITY_INVOCATION_REASON_CODES as readonly string[]).includes(value);
}
