/**
 * Short-lived, single-use owner gesture capabilities for bounded Companion write/sign actions.
 *
 * This is NOT a permission system, grant, tool scope, model route, memory scope or operator
 * identity. A capability only records that the authenticated owner just confirmed one exact
 * action against one exact target revision (and optional bubble). It is consumed once, expires
 * within minutes and can be revoked. The first-phase action/target whitelists are deliberately
 * closed: there is no generic/wildcard action, no admin/tool/grant capability, and no API here
 * that can widen access.
 *
 * Trust boundary: `actor: { kind: "owner", ownerId }` must be derived by the trusted host from
 * an authenticated owner gesture. This module performs no transport authentication. A route,
 * UI bridge or long-lived bearer token MUST authenticate the owner before calling `issue`;
 * it must never forward untrusted request fields straight into `issue`. Companion/model/bot
 * roles can never self-issue, even by claiming `kind: "owner"`. Wiring this service into the
 * host/UI is intentionally left to the next integration step.
 */
import { randomBytes } from "node:crypto";
import { sha256Hex } from "./hashing.ts";

/**
 * Closed first-phase action whitelist. Do not extend this list with tool execution, permission
 * grants, policy/settings changes or generic confirmations. Every entry is one bounded owner
 * decision on a Companion self-revision or proposal.
 */
export const COMPANION_ACTION_CAPABILITIES = Object.freeze([
  "self_revision.propose_approve",
  "self_revision.reject",
  "self_revision.activate",
  "self_revision.rollback",
  "proposal.confirm",
  "proposal.dismiss",
] as const);

export type CompanionActionCapability = (typeof COMPANION_ACTION_CAPABILITIES)[number];

/** Closed target-kind whitelist. Target ids/revisions/bubble ids are still bound per token. */
export const COMPANION_ACTION_TARGET_KINDS = Object.freeze([
  "companion_message",
  "self_revision",
  "proposal",
] as const);

export type CompanionActionTargetKind = (typeof COMPANION_ACTION_TARGET_KINDS)[number];

export const COMPANION_ACTION_LIMITS = Object.freeze({
  /** Default lifetime when the trusted caller omits `ttlSeconds`. */
  defaultTtlSeconds: 120,
  /** A capability must be positive-lived. */
  minTtlSeconds: 1,
  /** Hard upper bound: five minutes, regardless of caller input. */
  maxTtlSeconds: 300,
  /** 32 random bytes = 256 bits of CSPRNG entropy per token. */
  tokenBytes: 32,
  tokenPrefix: "cac1_",
  maxTokenLength: 512,
  maxIdLength: 128,
  maxOwnerIdLength: 128,
  maxTargetIdLength: 256,
  maxRevisionLength: 128,
  maxBubbleIdLength: 256,
  maxNonceLength: 128,
  maxRevokeReasonLength: 200,
  maxPageSize: 500,
} as const);

export type CompanionActionRevision = string | number;

/** Host-authenticated owner actor. `kind` is fixed; no model/bot/companion variant exists. */
export interface CompanionActionTrustedOwner {
  readonly kind: "owner";
  readonly ownerId: string;
}

export interface CompanionActionTargetInput {
  readonly kind: CompanionActionTargetKind;
  readonly id: string;
  /** Revision/version observed by the owner when the gesture was made; stored type-exactly. */
  readonly revision: CompanionActionRevision;
  readonly bubbleId?: string | null;
}

export interface CompanionActionTargetView {
  readonly kind: CompanionActionTargetKind;
  readonly id: string;
  readonly revision: CompanionActionRevision;
  readonly bubbleId: string | null;
}

export type CompanionActionCapabilityStatus = "active" | "consumed" | "revoked" | "expired";

/**
 * Safe projection returned by get/inspect/list and by consume/revoke. It never contains the
 * plaintext token or the token hash.
 */
export interface CompanionActionCapabilityView {
  readonly id: string;
  readonly ownerId: string;
  readonly action: CompanionActionCapability;
  readonly target: CompanionActionTargetView;
  readonly issuedBy: Readonly<{ readonly kind: "owner"; readonly id: string }>;
  /** Optional caller-supplied correlation id; metadata only, never a secret or auth factor. */
  readonly nonce: string | null;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly consumedAt: string | null;
  readonly consumedOutcome: "allowed" | null;
  readonly revokedAt: string | null;
  readonly revokeReason: string | null;
  /** Optimistic row token; increments once on consume and once on revoke. */
  readonly version: number;
  /** Computed against the store clock (or the explicit consume `now`). */
  readonly status: CompanionActionCapabilityStatus;
}

export interface IssueCompanionActionCapabilityInput {
  readonly actor: CompanionActionTrustedOwner;
  readonly action: CompanionActionCapability;
  readonly target: CompanionActionTargetInput;
  /** Bounded integer seconds, default 120, allowed 1..300. 0/negative/over-limit are rejected. */
  readonly ttlSeconds?: number;
  readonly nonce?: string | null;
}

export interface IssueCompanionActionCapabilityResult {
  readonly capabilityId: string;
  /** Plaintext capability token. Returned exactly once; only its SHA-256 is persisted. */
  readonly token: string;
  readonly expiresAt: string;
}

/**
 * Consume request. `target` identifies kind + id only; the expected revision/version is the
 * separate `targetRevision` and is compared type-exactly with the issued binding.
 */
export interface ConsumeCompanionActionCapabilityRequest {
  readonly action: CompanionActionCapability;
  readonly target: Readonly<{ readonly kind: CompanionActionTargetKind; readonly id: string }>;
  readonly targetRevision: CompanionActionRevision;
  readonly bubbleId?: string | null;
  /**
   * Injectable clock for deterministic expiry tests; canonicalized to UTC ISO when present.
   * Must be supplied by the trusted caller/test only and never copied from untrusted input.
   */
  readonly now?: string;
}

export type CompanionActionCapabilityErrorCode =
  | "CAPABILITY_INVALID"
  | "CAPABILITY_FORBIDDEN"
  | "CAPABILITY_NOT_FOUND"
  | "CAPABILITY_ACTION_MISMATCH"
  | "CAPABILITY_TARGET_MISMATCH"
  | "CAPABILITY_EXPIRED"
  | "CAPABILITY_REVOKED"
  | "CAPABILITY_ALREADY_USED"
  | "CAPABILITY_CONFLICT"
  | "CAPABILITY_STORAGE_FAILED";

export class CompanionActionCapabilityError extends Error {
  readonly code: CompanionActionCapabilityErrorCode;
  readonly detail?: Readonly<Record<string, unknown>>;

  constructor(
    code: CompanionActionCapabilityErrorCode,
    message: string,
    detail?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
    this.name = "CompanionActionCapabilityError";
    this.code = code;
    this.detail = detail;
  }
}

export function isCompanionActionCapability(value: unknown): value is CompanionActionCapability {
  return typeof value === "string"
    && (COMPANION_ACTION_CAPABILITIES as readonly string[]).includes(value);
}

export function isCompanionActionTargetKind(value: unknown): value is CompanionActionTargetKind {
  return typeof value === "string"
    && (COMPANION_ACTION_TARGET_KINDS as readonly string[]).includes(value);
}

/**
 * Generate one unprefixed-to-the-DB secret token plus the SHA-256 hash that is safe to store.
 * 256 bits of `crypto.randomBytes` make guessing infeasible; the plaintext never leaves the
 * caller's issue result and is never accepted by any storage API other than `consume`.
 */
export function createCompanionActionToken(): { readonly token: string; readonly tokenHash: string } {
  const token = `${COMPANION_ACTION_LIMITS.tokenPrefix}${randomBytes(COMPANION_ACTION_LIMITS.tokenBytes).toString("base64url")}`;
  return { token, tokenHash: sha256Hex(token) };
}

/** SHA-256 hex of the exact token bytes; the only token-derived value persisted or compared. */
export function companionActionTokenHash(token: string): string {
  return sha256Hex(token);
}
