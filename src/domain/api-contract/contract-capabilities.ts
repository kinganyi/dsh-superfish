/**
 * Phase 0 v1 frozen contract — Capability Governance, Approval Tickets & Human Gate (WP3).
 *
 * Sources:
 * - `01` §1.5 DDL: `sf_capability_approval_tickets` and `sf_capability_execution_commands`
 *   CHECK closed sets, triggers, view `approval_history_v`, TTL limits and `args_json` cap.
 *   Cross-checked byte-for-byte against `p0-human-gate` `approval-tickets.sql.draft` and
 *   `src/storage/approval-ticket-store.ts` types.
 * - `01` §1.2 P0-02: `OwnerDecisionProof` HMAC + private WeakSet identity + private
 *   `VERIFIED_OWNER_CTX` WeakMap. Pure types here describe serializable read views ONLY —
 *   never embed `WeakMap` / `WeakSet` instances in DTOs, and never accept caller-supplied actor.
 * - `01` §1.4 / §3.1 / §3.2: PDP decision triad (`allow_policy | ask_owner | deny`), risk floor,
 *   `sf_capability_catalog` CHECK closed sets.
 * - `01` §1.14: Gate-P0-Security `SEC-T01`..`SEC-T15` exact 15-case closed set.
 * - `01` §5.7 (3): canonical JSON rules for cross-language `actionDigest` computation.
 *
 * Purity: zero `node:*` / host imports; `as const` closed sets, pure types, pure functions.
 */

export const CONTRACT_CAPABILITIES_SCHEMA_VERSION = 1 as const;

/** `close_reason` closed set (`sf_capability_approval_tickets.close_reason` CHECK order). */
export const APPROVAL_TICKET_CLOSE_REASONS = [
  "CONSUMED",
  "OWNER_DENIED",
  "OWNER_CANCELLED",
  "REQUEST_ABORTED",
  "APPROVAL_TIMEOUT",
] as const;
export type ApprovalTicketCloseReason = (typeof APPROVAL_TICKET_CLOSE_REASONS)[number];
export type CapabilityApprovalCloseReason = ApprovalTicketCloseReason;
export const CAPABILITY_TICKET_CLOSE_REASONS = APPROVAL_TICKET_CLOSE_REASONS;

export const APPROVAL_TICKET_STATUSES = ["pending", "consumed", "denied", "cancelled", "expired"] as const;
export type ApprovalTicketStatus = (typeof APPROVAL_TICKET_STATUSES)[number];

export const APPROVAL_TICKET_DECISIONS = ["allow", "deny"] as const;
export type ApprovalTicketDecision = (typeof APPROVAL_TICKET_DECISIONS)[number];

export const APPROVAL_CLOSED_BY_KINDS = ["human", "runtime"] as const;
export type ApprovalClosedByKind = (typeof APPROVAL_CLOSED_BY_KINDS)[number];

export const CAPABILITY_RISK_CLASSES = ["read", "write", "egress", "execute", "destructive"] as const;
export type CapabilityRiskClass = (typeof CAPABILITY_RISK_CLASSES)[number];

/** Execution pump command states (`sf_capability_execution_commands.state` CHECK). */
export const EXECUTION_COMMAND_STATES = ["queued", "running", "succeeded", "failed"] as const;
export type ExecutionCommandState = (typeof EXECUTION_COMMAND_STATES)[number];

/** Unique PDP decision kinds (`01` §1.4, §3.1, §3.2 `default_policy` CHECK). */
export const PDP_DECISION_KINDS = ["allow_policy", "ask_owner", "deny"] as const;
export type PdpDecisionKind = (typeof PDP_DECISION_KINDS)[number];
export type CapabilityDefaultPolicy = PdpDecisionKind;

export const CAPABILITY_CATALOG_SOURCES = [
  "native",
  "plugin",
  "superfish",
  "mcp",
  "companion_builtin",
  "carrier",
] as const;
export type CapabilityCatalogSource = (typeof CAPABILITY_CATALOG_SOURCES)[number];

export const CAPABILITY_EFFECT_KINDS = [
  "none_read",
  "local_write",
  "external_write",
  "network",
  "local_exec",
] as const;
export type CapabilityEffectKind = (typeof CAPABILITY_EFFECT_KINDS)[number];

export const CAPABILITY_CATALOG_LIFECYCLES = ["active", "unavailable", "deprecated"] as const;
export type CapabilityCatalogLifecycle = (typeof CAPABILITY_CATALOG_LIFECYCLES)[number];

/** Gate-P0-Security exact 15 caseIds (`01` §1.14 and `integration-contract-notes.md` §一). */
export const SEC_GATE_CASE_IDS = [
  "SEC-T01",
  "SEC-T02",
  "SEC-T03",
  "SEC-T04",
  "SEC-T05",
  "SEC-T06",
  "SEC-T07",
  "SEC-T08",
  "SEC-T09",
  "SEC-T10",
  "SEC-T11",
  "SEC-T12",
  "SEC-T13",
  "SEC-T14",
  "SEC-T15",
] as const;
export type SecGateCaseId = (typeof SEC_GATE_CASE_IDS)[number];

export const P0_SECURITY_ITEM_IDS = [
  "P0-01",
  "P0-02",
  "P0-03",
  "P0-04",
  "P0-05",
  "P0-06",
  "P0-07",
  "P0-08",
  "P0-09",
  "P0-10",
  "P0-11",
  "P0-12",
  "P0-13",
  "P0-14",
] as const;
export type P0SecurityItemId = (typeof P0_SECURITY_ITEM_IDS)[number];

export const DEFAULT_APPROVAL_WAIT_TTL_MS = 24 * 60 * 60 * 1000;
export const MIN_APPROVAL_WAIT_TTL_MS = 5 * 60 * 1000;
export const MAX_APPROVAL_WAIT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const APPROVAL_TICKET_ARGS_JSON_MAX_BYTES = 65_536;
export const DEFAULT_CAPABILITY_APPROVAL_TTL_HOURS = 24 as const;

export const CAPABILITIES_API_PREFIX = "/capabilities" as const;
export const POLICIES_API_PREFIX = "/policies" as const;
export const APPROVALS_API_PREFIX = "/approvals" as const;

/** Canonical DDL snake_case projection for ticket rows (explicitly includes `close_reason`). */
export interface CapabilityApprovalTicketSqlRowDto {
  readonly id: string;
  readonly owner_id: string;
  readonly bot_id: string | null;
  readonly session_id: string;
  readonly agent_id: string;
  readonly call_id: string;
  readonly capability_id: string;
  readonly action_digest: string;
  readonly args_json: string;
  readonly summary_zh: string;
  readonly risk_class: CapabilityRiskClass;
  readonly status: ApprovalTicketStatus;
  readonly decision: ApprovalTicketDecision | null;
  readonly close_reason: ApprovalTicketCloseReason | null;
  readonly closed_by_kind: ApprovalClosedByKind | null;
  readonly human_actor_id: string | null;
  readonly requested_at: string;
  readonly expires_at: string;
  readonly decided_at: string | null;
  readonly consumed_at: string | null;
  readonly execution_command_id: string | null;
}

/** camelCase ticket DTO — structurally aligned with `ApprovalTicketRecord` in `approval-ticket-store.ts`. */
export interface CapabilityApprovalTicketDto {
  readonly id: string;
  readonly ownerId: string;
  readonly botId: string | null;
  readonly sessionId: string;
  readonly agentId: string;
  readonly callId: string;
  readonly capabilityId: string;
  readonly actionDigest: string;
  readonly argsJson: string;
  readonly summaryZh: string;
  readonly riskClass: CapabilityRiskClass;
  readonly status: ApprovalTicketStatus;
  readonly decision: ApprovalTicketDecision | null;
  readonly closeReason: ApprovalTicketCloseReason | null;
  readonly closedByKind: ApprovalClosedByKind | null;
  readonly humanActorId: string | null;
  readonly requestedAt: string;
  readonly expiresAt: string;
  readonly decidedAt: string | null;
  readonly consumedAt: string | null;
  readonly executionCommandId: string | null;
}

/** Row shape of the `approval_history_v` UNION ALL view (`01` §1.5 DDL lines 196–203). */
export interface ApprovalHistoryViewRowDto {
  readonly ticket_id: string;
  readonly session_id: string;
  readonly capability_id: string;
  readonly status: string;
  readonly close_reason: string | null;
  readonly label_verified: 0 | 1;
  readonly decided_at: string | null;
  readonly consumed_at: string | null;
  readonly requested_at: string;
  readonly expires_at: string;
}

/** Request to submit a pending ticket (server computes `actionDigest` from canonical args). */
export interface CreateCapabilityApprovalTicketRequestDto {
  readonly ownerId: string;
  readonly botId?: string | null;
  readonly sessionId: string;
  readonly agentId: string;
  readonly callId: string;
  readonly capabilityId: string;
  readonly stableKey?: string | null;
  readonly scope?: string | null;
  readonly args: unknown;
  readonly summaryZh: string;
  readonly riskClass: CapabilityRiskClass;
  readonly ttlMs?: number;
  readonly actionDigest?: string;
}

/**
 * Authenticated owner decision input. Deliberately has NO `actor` / `actorId` field:
 * the route must derive `principalId` from the verified `peer.principal.id` and proof (`01` §1.2).
 */
export interface DecideCapabilityApprovalTicketRequestDto {
  readonly decision: ApprovalTicketDecision;
  readonly expectedActionDigest: string;
  readonly note?: string;
}

export interface CapabilityExecutionCommandDto {
  readonly commandId: string;
  readonly ticketId: string;
  readonly actionDigest: string;
  readonly state: ExecutionCommandState;
  readonly attemptCount: number;
  readonly resultSummaryJson: string | null;
  readonly errorCode: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ActionDigestBindingDto {
  readonly actionDigest: string;
  readonly ticketId: string;
  readonly capabilityId: string;
  readonly expiresAt: string;
}

/** Serializable claims payload signed by the module-private HMAC (`01` §1.2). Pure data, no WeakMap. */
export interface OwnerDecisionProofClaimsDto {
  readonly requestId: string;
  readonly actionDigest: string;
  readonly principalId: string;
  readonly exp: number;
  readonly jti: string;
}

/** Read-only view of the private `VERIFIED_OWNER_CTX` WeakMap entry (`{ principalId, authSource }`). */
export interface VerifiedOwnerContextViewDto {
  readonly principalId: string;
  readonly authSource: string;
}

/**
 * Read-only, JSON-serializable view of a human-gate proof context for audit/UI inspection.
 * Contains NO WeakMap/WeakSet instances and NO HMAC secret key material.
 */
export interface HumanGateProofContextViewDto {
  readonly verified: boolean;
  readonly principalId: string | null;
  readonly authSource: string | null;
  readonly requestId: string | null;
  readonly actionDigest: string | null;
  readonly expMs: number | null;
}

/** `sf_capability_catalog` row DTO (`01` §3.2). */
export interface CapabilityCatalogEntryDto {
  readonly capabilityId: string;
  readonly stableKey: string;
  readonly source: CapabilityCatalogSource;
  readonly toolName: string;
  readonly providerRef: string | null;
  readonly displayNameZh: string;
  readonly descriptionZh: string;
  readonly riskClass: CapabilityRiskClass;
  readonly effectKind: CapabilityEffectKind;
  readonly idempotent: boolean;
  readonly paramsSchemaJson: string;
  readonly defaultPolicy: CapabilityDefaultPolicy;
  readonly defaultScopeJson: string;
  readonly enabled: boolean;
  readonly lifecycle: CapabilityCatalogLifecycle;
  readonly metaJson: string;
  readonly discoveredAt: string;
  readonly lastSeenAt: string;
}

export interface CapabilityBudgetSpecDto {
  readonly maxCalls?: number;
  readonly maxTokens?: number;
  readonly windowSeconds?: number;
}

export type PdpDecisionDto =
  | {
      readonly kind: "allow_policy";
      readonly policyId: string;
      readonly policyVersion: number;
      readonly humanReasonZh?: string;
      readonly riskFloorApplied?: boolean;
      readonly budgetSpec?: CapabilityBudgetSpecDto;
    }
  | {
      readonly kind: "ask_owner";
      readonly humanGateLevel: string;
      readonly policyId?: string;
      readonly policyVersion?: number;
      readonly humanReasonZh: string;
      readonly riskFloorApplied: boolean;
      readonly budgetSpec?: CapabilityBudgetSpecDto;
    }
  | {
      readonly kind: "deny";
      readonly reasonCode: string;
      readonly humanMessage: string;
      readonly riskFloorApplied?: boolean;
    };

function inClosedSet<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (values as readonly string[]).includes(value);
}

export function isApprovalTicketCloseReason(value: unknown): value is ApprovalTicketCloseReason {
  return inClosedSet(APPROVAL_TICKET_CLOSE_REASONS, value);
}

export function isApprovalTicketStatus(value: unknown): value is ApprovalTicketStatus {
  return inClosedSet(APPROVAL_TICKET_STATUSES, value);
}

export function isCapabilityRiskClass(value: unknown): value is CapabilityRiskClass {
  return inClosedSet(CAPABILITY_RISK_CLASSES, value);
}

export function isExecutionCommandState(value: unknown): value is ExecutionCommandState {
  return inClosedSet(EXECUTION_COMMAND_STATES, value);
}

export function isPdpDecisionKind(value: unknown): value is PdpDecisionKind {
  return inClosedSet(PDP_DECISION_KINDS, value);
}

export function isActionDigest(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

/** Mirrors `trg_cap_approval_tickets_guard`: only `pending` -> one terminal state, never terminal-to-anything. */
export function isApprovalTicketStatusTransitionAllowed(
  from: ApprovalTicketStatus,
  to: ApprovalTicketStatus,
): boolean {
  return from === "pending" && (to === "consumed" || to === "denied" || to === "cancelled" || to === "expired");
}

/** Mirrors `trg_cap_exec_commands_guard`: `queued -> running -> succeeded|failed` only. */
export function isExecutionCommandStateTransitionAllowed(
  from: ExecutionCommandState,
  to: ExecutionCommandState,
): boolean {
  if (from === "queued") return to === "running";
  if (from === "running") return to === "succeeded" || to === "failed";
  return false;
}

function compareUnicodeCodePoints(a: string, b: string): number {
  const itA = Array.from(a);
  const itB = Array.from(b);
  const len = Math.min(itA.length, itB.length);
  for (let i = 0; i < len; i += 1) {
    const diff = (itA[i].codePointAt(0) ?? 0) - (itB[i].codePointAt(0) ?? 0);
    if (diff !== 0) return diff;
  }
  return itA.length - itB.length;
}

/**
 * Canonical JSON serializer (`01` §5.7 (3)):
 * 1. Object keys sorted recursively by Unicode code point ascending; array order preserved.
 * 2. Strings emitted without escaping non-ASCII (Han/emoji kept raw; control chars escaped by JSON string rules).
 * 3. Zero whitespace (`:` and `,` tight).
 * 4. Numbers must be safe integers (`NaN`/`Infinity`/floats rejected); `undefined`/functions/symbols/bigint rejected
 *    (including object properties whose value is `undefined` — never silently drop keys).
 */
export function canonicalizeProtocolJson(value: unknown): string {
  if (value === null) return "null";
  const t = typeof value;
  if (t === "string") return JSON.stringify(value);
  if (t === "boolean") return value ? "true" : "false";
  if (t === "number") {
    if (!Number.isSafeInteger(value)) {
      throw new TypeError("canonicalizeProtocolJson only accepts safe integers");
    }
    return Object.is(value, -0) ? "0" : String(value);
  }
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const item of value) {
      if (item === undefined) throw new TypeError("undefined array item is forbidden in canonical JSON");
      parts.push(canonicalizeProtocolJson(item));
    }
    return `[${parts.join(",")}]`;
  }
  if (t === "object") {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      throw new TypeError("canonicalizeProtocolJson only accepts plain objects, arrays and primitives");
    }
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort(compareUnicodeCodePoints);
    const parts: string[] = [];
    for (const key of keys) {
      const v = record[key];
      if (v === undefined) throw new TypeError("undefined field value is forbidden in canonical JSON");
      parts.push(`${JSON.stringify(key)}:${canonicalizeProtocolJson(v)}`);
    }
    return `{${parts.join(",")}}`;
  }
  throw new TypeError(`Unsupported canonical JSON value type: ${t}`);
}

export function tryCanonicalizeProtocolJson(value: unknown): string | null {
  try {
    return canonicalizeProtocolJson(value);
  } catch {
    return null;
  }
}

/** `riskFloor` rule (`01` §1.4 line 59): only read + none_read + idempotent non-credential may use `allow_policy`. */
export function isEligibleForAllowPolicy(
  capability: Pick<CapabilityCatalogEntryDto, "riskClass" | "effectKind" | "idempotent">,
  options?: { readonly touchesCredential?: boolean },
): boolean {
  if (options?.touchesCredential === true) return false;
  return capability.riskClass === "read" && capability.effectKind === "none_read" && capability.idempotent === true;
}
