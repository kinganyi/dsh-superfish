/**
 * Companion capability owner-grant ledger contracts (control database, migration 0042 / v57).
 *
 * A grant is a host-trusted, single-use authorization slip minted by trusted host code only after
 * a real owner confirmation. It binds one capability id, one exact non-wildcard scope, the bound
 * owner and optional call / agent / session binding ids. The plaintext grant token is returned by
 * `issue()` exactly once and is NEVER stored: the ledger keeps only its lowercase SHA-256 hex
 * digest. Safe `peek` / `list` records never contain the token or its digest.
 *
 * The ledger is additive only. A row is immutable after issue except the single permitted
 * unconsumed -> consumed transition (`consumed_at IS NULL` conditional UPDATE). Rows are never
 * deleted.
 */

export const COMPANION_CAPABILITY_GRANT_LIMITS = Object.freeze({
  ttlMsDefault: 30_000,
  ttlMsMax: 300_000,
  idMaxChars: 128,
  scopeMaxChars: 128,
  bindingMaxChars: 128,
  maxPageSize: 200,
} as const);

/** Lifecycle outcome of one grant row. `issued` is the only initial state. */
export const COMPANION_CAPABILITY_GRANT_OUTCOMES = Object.freeze(["issued", "consumed"] as const);
export type CompanionCapabilityGrantOutcome = (typeof COMPANION_CAPABILITY_GRANT_OUTCOMES)[number];

/** Closed fixed reason-code whitelist paired with the outcome. */
export const COMPANION_CAPABILITY_GRANT_REASON_CODES = Object.freeze([
  "OWNER_GRANT_ISSUED",
  "OWNER_GRANT_CONSUMED",
] as const);
export type CompanionCapabilityGrantReasonCode =
  (typeof COMPANION_CAPABILITY_GRANT_REASON_CODES)[number];

/** Safe grant view. Never includes the token or token hash. */
export interface CompanionCapabilityGrantRecord {
  readonly seq: number;
  /** Non-secret ledger record id (`cg_<ULID>`). */
  readonly id: string;
  readonly capabilityId: string;
  readonly scope: string;
  readonly ownerId: string;
  readonly callId: string | null;
  readonly agentId: string | null;
  readonly sessionId: string | null;
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly consumedAt: string | null;
  readonly outcome: CompanionCapabilityGrantOutcome;
  readonly reasonCode: CompanionCapabilityGrantReasonCode;
}

/**
 * The only time a plaintext grant token exists: the return value of issue(). `grantId` is a
 * bearer-like secret; callers must hand it only to the host-internal Gateway redeem path.
 */
export interface CompanionCapabilityGrantIssued {
  readonly grantId: string;
  readonly id: string;
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly ttlMs: number;
}

export const COMPANION_CAPABILITY_GRANT_MESSAGES = Object.freeze({
  GRANT_INVALID: "能力授权凭证参数无效。",
  GRANT_NOT_FOUND: "没有找到这个能力授权凭证。",
  GRANT_EXPIRED: "能力授权凭证已过期。",
  GRANT_ALREADY_CONSUMED: "能力授权凭证已使用。",
  GRANT_BINDING_MISMATCH: "能力授权凭证与本次调用不匹配。",
  GRANT_STORAGE_FAILED: "能力授权凭证存储失败。",
});

export function isCompanionCapabilityGrantOutcome(value: unknown): value is CompanionCapabilityGrantOutcome {
  return typeof value === "string"
    && (COMPANION_CAPABILITY_GRANT_OUTCOMES as readonly string[]).includes(value);
}

export function isCompanionCapabilityGrantReasonCode(
  value: unknown,
): value is CompanionCapabilityGrantReasonCode {
  return typeof value === "string"
    && (COMPANION_CAPABILITY_GRANT_REASON_CODES as readonly string[]).includes(value);
}
