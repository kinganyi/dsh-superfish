/**
 * Companion capability owner-grant request contracts (control database, migration 0043 / v58).
 *
 * A request is only the "waiting for the owner to decide" record for one read-only capability
 * call. It is NOT a permission: only the owner allow path mints exactly one single-use grant in
 * the same transaction via CompanionCapabilityGrantStore.issue(). Request rows carry ids and
 * closed enums and timestamps only — no prompt, arguments, output, note, actor or token.
 *
 * `RequestView` is the only public shape (12 whitelisted keys); it never contains ownerId,
 * grantRef, token or any secret. The non-secret `grantRef` is the public ledger id (cg_...), not
 * the bearer grant token.
 */

export const COMPANION_CAPABILITY_GRANT_REQUEST_LIMITS = Object.freeze({
  ttlMsDefault: 60_000,
  ttlMsMax: 120_000,
  pendingMaxPerOwner: 20,
  pendingMaxPerSession: 1,
  listDefaultLimit: 20,
  listMaxLimit: 50,
  idMaxChars: 128,
  scopeMaxChars: 128,
  bindingMaxChars: 128,
} as const);

export const COMPANION_CAPABILITY_GRANT_REQUEST_STATES = Object.freeze([
  "pending",
  "allowed",
  "denied",
  "cancelled",
  "expired",
  "consumed",
] as const);
export type CompanionCapabilityGrantRequestState =
  (typeof COMPANION_CAPABILITY_GRANT_REQUEST_STATES)[number];

export const COMPANION_CAPABILITY_GRANT_REQUEST_CLOSE_REASONS = Object.freeze([
  "OWNER_DENIED",
  "OWNER_CANCELLED",
  "REQUEST_EXPIRED",
  "GRANT_EXPIRED_UNUSED",
  "OWNER_GRANT_CONSUMED",
] as const);
export type CompanionCapabilityGrantRequestCloseReason =
  (typeof COMPANION_CAPABILITY_GRANT_REQUEST_CLOSE_REASONS)[number];

/** The only public shape: exactly these 12 keys, never ownerId/grantRef/token. */
export interface CompanionCapabilityGrantRequestView {
  readonly requestId: string;
  readonly capabilityId: string;
  readonly scope: string;
  readonly callId: string;
  readonly agentId: string;
  readonly sessionId: string;
  readonly requestedAt: string;
  readonly expiresAt: string;
  readonly state: CompanionCapabilityGrantRequestState;
  readonly decidedAt: string | null;
  readonly grantExpiresAt: string | null;
  readonly consumedAt: string | null;
}

/** Host-internal record: the view plus the non-public ledger fields the service needs. */
export interface CompanionCapabilityGrantRequestRecord extends CompanionCapabilityGrantRequestView {
  readonly seq: number;
  readonly grantRef: string | null;
  readonly lastAuditId: string | null;
  readonly closeReason: CompanionCapabilityGrantRequestCloseReason | null;
}

export const COMPANION_CAPABILITY_GRANT_REQUEST_MESSAGES: Readonly<Record<string, string>> = Object.freeze({
  GRANT_REQUEST_INVALID: "能力授权申请无效。",
  GRANT_REQUEST_NOT_FOUND: "没有找到这个能力授权申请。",
  GRANT_REQUEST_NOT_PENDING: "这个能力授权申请已不在待确认状态。",
  GRANT_REQUEST_EXPIRED: "这个能力授权申请已过期。",
  GRANT_REQUEST_POLICY_DENIED: "能力访问策略不允许这次申请。",
  GRANT_REQUEST_NOT_REQUIRED: "这个能力不需要主人确认。",
  GRANT_REQUEST_UNSUPPORTED: "这个能力不支持通过授权申请执行。",
  GRANT_REQUEST_DUPLICATE: "这个能力授权申请已存在。",
  GRANT_REQUEST_CONFLICT: "同一调用的能力授权申请与已有申请不一致。",
  GRANT_REQUEST_LIMIT_EXCEEDED: "待确认的能力授权申请超过上限。",
  GRANT_REQUEST_BINDING_MISMATCH: "能力授权申请与本次调用不匹配。",
  GRANT_REQUEST_TOKEN_UNAVAILABLE: "能力授权申请暂时无法兑换。",
  GRANT_REQUEST_STORAGE_FAILED: "能力授权申请存储失败。",
  GRANT_REQUEST_GRANT_FAILED: "能力授权申请未能发出授权。",
  GRANT_REQUEST_POLICY_CHANGED: "能力访问策略在申请期间发生了变化。",
});

export function isCompanionCapabilityGrantRequestState(
  value: unknown,
): value is CompanionCapabilityGrantRequestState {
  return typeof value === "string"
    && (COMPANION_CAPABILITY_GRANT_REQUEST_STATES as readonly string[]).includes(value);
}

export function isCompanionCapabilityGrantRequestCloseReason(
  value: unknown,
): value is CompanionCapabilityGrantRequestCloseReason {
  return typeof value === "string"
    && (COMPANION_CAPABILITY_GRANT_REQUEST_CLOSE_REASONS as readonly string[]).includes(value);
}

/** Project a host-internal record to the exact 12-key public view (whitelist copy). */
export function toCompanionCapabilityGrantRequestView(
  record: CompanionCapabilityGrantRequestRecord,
): CompanionCapabilityGrantRequestView {
  return Object.freeze({
    requestId: record.requestId,
    capabilityId: record.capabilityId,
    scope: record.scope,
    callId: record.callId,
    agentId: record.agentId,
    sessionId: record.sessionId,
    requestedAt: record.requestedAt,
    expiresAt: record.expiresAt,
    state: record.state,
    decidedAt: record.decidedAt,
    grantExpiresAt: record.grantExpiresAt,
    consumedAt: record.consumedAt,
  });
}
