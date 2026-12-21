/**
 * Companion capability registry / owner-policy contracts (control database, migration 0030 / v45).
 *
 * This module is the DATA + POLICY kernel only. It describes a tool capability hosted by trusted
 * host code, an owner's bounded policy for it, and the resulting pre-invocation decision. It does
 * NOT register real tools, discover providers, mint grant tokens, execute tools, expose HTTP/UI
 * or implement the future host Gateway. A capability manifest is declared by a trusted host
 * entrypoint (`registerCapability`), never by a model; risk class/effect kind and the derived
 * `riskFloor` are immutable. A future host Gateway must check `resolveCapabilityPolicy` before any
 * call; `auto_allowed_candidate` is only a candidate, never an authorization by itself.
 */

/** Closed capability-source whitelist. `carrier` is reserved for a future host-mediated carrier. */
export const COMPANION_CAPABILITY_SOURCES = Object.freeze([
  "native",
  "plugin",
  "superfish",
  "mcp",
  "carrier",
] as const);
export type CompanionCapabilitySource = (typeof COMPANION_CAPABILITY_SOURCES)[number];

/** Closed risk-class whitelist. Non-`read` classes never become auto-allowed. */
export const COMPANION_CAPABILITY_RISK_CLASSES = Object.freeze([
  "read",
  "write",
  "egress",
  "execute",
  "destructive",
] as const);
export type CompanionCapabilityRiskClass = (typeof COMPANION_CAPABILITY_RISK_CLASSES)[number];

/** Closed effect whitelist. */
export const COMPANION_CAPABILITY_EFFECT_KINDS = Object.freeze([
  "none_read",
  "local_write",
  "external_write",
  "network",
  "local_exec",
] as const);
export type CompanionCapabilityEffectKind = (typeof COMPANION_CAPABILITY_EFFECT_KINDS)[number];

/**
 * Risk floor derived from the manifest (never accepted from a caller and never lowered by owner
 * configuration). `auto_allowed_candidate` exists only for read + idempotent + effect none_read;
 * every other combination is `owner_confirm`.
 */
export const COMPANION_CAPABILITY_RISK_FLOORS = Object.freeze([
  "owner_confirm",
  "auto_allowed_candidate",
] as const);
export type CompanionCapabilityRiskFloor = (typeof COMPANION_CAPABILITY_RISK_FLOORS)[number];

/**
 * Only the host Gateway may invoke capabilities in production. Direct/native execution markers
 * are rejected at registration; this kernel performs no invocation at all.
 */
export const COMPANION_CAPABILITY_TOOL_PROVIDERS = Object.freeze(["host_gateway"] as const);
export type CompanionCapabilityToolProvider = (typeof COMPANION_CAPABILITY_TOOL_PROVIDERS)[number];

export const COMPANION_CAPABILITY_LIMITS = Object.freeze({
  idMaxChars: 128,
  stableKeyMaxChars: 256,
  sourceIdMaxChars: 64,
  toolNameMaxChars: 128,
  sourceRefMaxChars: 256,
  displayNameMaxChars: 120,
  descriptionMaxChars: 500,
  inputSchemaMaxChars: 8192,
  inputSchemaMaxDepth: 16,
  argsDigestMaxChars: 128,
  ownerIdMaxChars: 128,
  maxScopes: 32,
  scopeMaxChars: 128,
  maxCallsPerWindowMax: 1000,
  windowSecondsMax: 86_400,
  noteMaxChars: 500,
  maxPageSize: 200,
} as const);

export type CompanionCapabilityJson =
  | string
  | number
  | boolean
  | null
  | readonly CompanionCapabilityJson[]
  | { readonly [key: string]: CompanionCapabilityJson };

export interface CompanionCapabilityBudget {
  readonly maxCallsPerWindow: number;
  readonly windowSeconds: number;
}

/** Immutable manifest view. `riskFloor` is always derived, never stored from caller input. */
export interface CompanionCapabilityManifest {
  readonly id: string;
  readonly stableKey: string;
  readonly sourceId: string;
  readonly toolName: string;
  readonly displayName: string;
  readonly description: string;
  readonly source: CompanionCapabilitySource;
  readonly sourceRef: string;
  readonly riskClass: CompanionCapabilityRiskClass;
  readonly effectKind: CompanionCapabilityEffectKind;
  readonly idempotent: boolean;
  /** Derived from sourceId+toolName; the only accepted production executor marker. */
  readonly riskFloor: CompanionCapabilityRiskFloor;
  readonly toolProvider: CompanionCapabilityToolProvider;
  readonly inputSchema: Readonly<Record<string, CompanionCapabilityJson>>;
  readonly inputSchemaDigest: string;
  readonly argsDigestRequired: boolean;
  readonly enabled: boolean;
  readonly productionReady: boolean;
  readonly registeredAt: string;
  readonly updatedAt: string;
}

/** Input for the trusted-host registration entrypoint (never a model tool). */
export interface RegisterCompanionCapabilityInput {
  readonly sourceId: string;
  readonly toolName: string;
  readonly displayName: string;
  readonly description?: string;
  readonly source: CompanionCapabilitySource;
  readonly sourceRef: string;
  readonly riskClass: CompanionCapabilityRiskClass;
  readonly effectKind: CompanionCapabilityEffectKind;
  readonly idempotent: boolean;
  readonly toolProvider: CompanionCapabilityToolProvider;
  /** Bounded JSON-Schema-style summary; serialized canonically and hashed (never executed). */
  readonly inputSchema: Readonly<Record<string, CompanionCapabilityJson>>;
  readonly argsDigestRequired?: boolean;
  readonly enabled?: boolean;
  readonly productionReady?: boolean;
  readonly now?: string;
}

/**
 * Input for the owner-only configure entrypoint. There is deliberately no actor/ownerId/riskFloor/
 * configVersion/approvedBy field: the store binds the owner and computes version + derived fields.
 */
export interface ConfigureCompanionCapabilityOwnerInput {
  readonly capabilityId: string;
  readonly enabled: boolean;
  /** Defaults to false. True is rejected (CAPABILITY_RISK_CEILING) unless the risk floor allows it. */
  readonly allowAuto?: boolean;
  /** Exact ACL scopes. Empty means no scope is allowed; wildcards are rejected. */
  readonly allowedScopes?: readonly string[];
  readonly budget?: CompanionCapabilityBudget | null;
  readonly expiresAt?: string | null;
  readonly note?: string | null;
  readonly now?: string;
  /** Optional optimistic CAS token: must equal the current config version (0 when none). */
  readonly expectedConfigVersion?: number;
}

/** One immutable version of the bound owner's policy for a capability. */
export interface CompanionCapabilityOwnerConfig {
  readonly capabilityId: string;
  readonly ownerId: string;
  readonly configVersion: number;
  readonly enabled: boolean;
  readonly allowAuto: boolean;
  readonly allowedScopes: readonly string[];
  readonly budget: CompanionCapabilityBudget | null;
  readonly expiresAt: string | null;
  readonly note: string | null;
  readonly configuredAt: string;
  readonly configuredBy: "owner";
  readonly configuredById: string;
}

export type CompanionCapabilityPolicyOutcome = "auto_allowed" | "owner_confirm" | "deny";

export type CompanionCapabilityReasonCode =
  | "AUTO_ALLOWED"
  | "OWNER_CONFIRM_REQUIRED"
  | "CAPABILITY_NOT_ENABLED"
  | "DISABLED"
  | "EXPIRED"
  | "SCOPE_DENIED";

/**
 * Immutable pre-invocation decision. `outcome === "deny"` is a hard stop; `autoAllowed` is true
 * only for an explicit owner auto-allow of a read+idempotent+none_read capability with an exact
 * scope match and a live policy. `approvalRequired` is true for every non-auto decision
 * (owner-confirm and deny), so a consumer that forgets to check `outcome` still fails closed.
 */
export interface CompanionCapabilityPolicyDecision {
  readonly capabilityId: string;
  readonly configVersion: number;
  /** Effective usability (registered + manifest enabled + productionReady + owner enabled + fresh). */
  readonly enabled: boolean;
  readonly riskClass: CompanionCapabilityRiskClass | null;
  readonly effectKind: CompanionCapabilityEffectKind | null;
  readonly riskFloor: CompanionCapabilityRiskFloor | null;
  readonly approvalRequired: boolean;
  readonly autoAllowed: boolean;
  readonly outcome: CompanionCapabilityPolicyOutcome;
  readonly reasonCode: CompanionCapabilityReasonCode;
  readonly allowedScopes: readonly string[];
  readonly budget: CompanionCapabilityBudget | null;
  readonly stableKey: string | null;
}

export interface CompanionCapabilityAuditActor {
  readonly kind: "owner" | "host";
  readonly id: string;
}

/** Append-only audit record. It never contains tokens, hashes of tokens or credentials. */
export interface CompanionCapabilityAuditEvent {
  readonly seq: number;
  readonly actor: CompanionCapabilityAuditActor;
  readonly action: "register" | "configure";
  readonly capabilityId: string;
  readonly targetVersion: number;
  readonly reason: string | null;
  readonly at: string;
}

export type CompanionCapabilityRegistryErrorCode =
  | "CAPABILITY_INVALID"
  | "CAPABILITY_FORBIDDEN"
  | "CAPABILITY_NOT_FOUND"
  | "CAPABILITY_CONFLICT"
  | "CAPABILITY_RISK_CEILING"
  | "CAPABILITY_STORAGE_FAILED";

export class CompanionCapabilityRegistryError extends Error {
  readonly code: CompanionCapabilityRegistryErrorCode;
  readonly detail?: Readonly<Record<string, unknown>>;

  constructor(
    code: CompanionCapabilityRegistryErrorCode,
    message: string,
    detail?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
    this.name = "CompanionCapabilityRegistryError";
    this.code = code;
    this.detail = detail;
  }
}

export function isCompanionCapabilitySource(value: unknown): value is CompanionCapabilitySource {
  return typeof value === "string"
    && (COMPANION_CAPABILITY_SOURCES as readonly string[]).includes(value);
}

export function isCompanionCapabilityRiskClass(value: unknown): value is CompanionCapabilityRiskClass {
  return typeof value === "string"
    && (COMPANION_CAPABILITY_RISK_CLASSES as readonly string[]).includes(value);
}

export function isCompanionCapabilityEffectKind(value: unknown): value is CompanionCapabilityEffectKind {
  return typeof value === "string"
    && (COMPANION_CAPABILITY_EFFECT_KINDS as readonly string[]).includes(value);
}

export function isCompanionCapabilityToolProvider(value: unknown): value is CompanionCapabilityToolProvider {
  return typeof value === "string"
    && (COMPANION_CAPABILITY_TOOL_PROVIDERS as readonly string[]).includes(value);
}

/** The single source of truth for risk-floor derivation. */
export function deriveCompanionCapabilityRiskFloor(
  riskClass: CompanionCapabilityRiskClass,
  idempotent: boolean,
  effectKind: CompanionCapabilityEffectKind,
): CompanionCapabilityRiskFloor {
  return riskClass === "read" && idempotent && effectKind === "none_read"
    ? "auto_allowed_candidate"
    : "owner_confirm";
}
