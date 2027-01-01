/**
 * GovernanceKernel — the single small trusted computing base (ADR-1, Wave 3).
 * Pure Layer-2 domain module (zero host/FS/SQLite imports). Canonical home of:
 *  - attribution-envelope validation/resolution and the fail-closed `assertHumanGate`;
 *  - `normalizePolicyInput` / `normalizePolicySubject` (R-07 policy identity normalization);
 *  - `runAuditedControlTx` (atomic control write + event + four-slot allow audit);
 *  - `hasPathTraversal` and `redactSecrets` security primitives.
 * `executors-policy.ts`, `path-utils.ts` and `events-hashchain.ts` re-export the moved symbols,
 * so every existing import path and engine API stays unchanged.
 */
import { nextId } from "./ids.ts";
import { errResult, type DomainResult } from "./types.ts";

export interface GovernanceAuditEntry {
  readonly actorKind: string; readonly actorId: string; readonly action: string;
  readonly targetKind: string; readonly targetId: string; readonly decision: "allow" | "deny";
  readonly reason: string; readonly traceId: string; readonly eventId?: string | null;
  readonly onBehalfOf?: string | null; readonly recordedBy?: string; readonly delegationRef?: string | null;
}

export interface GovernanceEventEntry {
  readonly type: string; readonly actor: { readonly kind: string; readonly id: string };
  readonly subject: { readonly kind: string; readonly id: string };
  readonly payload: Readonly<Record<string, unknown>>;
  readonly refs: ReadonlyArray<{ readonly kind: string; readonly id: string }>; readonly traceId: string;
}

// ── Attribution envelope (four slots: actor / onBehalfOf / recordedBy / delegationRef) ─────────

export type ActorKind = "human" | "principal" | "citizen" | "bot" | "worker" | "plugin" | "panel";

export interface AttributionEnvelope {
  readonly actorKind: ActorKind; readonly actorId: string; readonly onBehalfOf: string | null;
  readonly recordedBy: string; readonly delegationRef: string | null;
}

export interface AttributionValidationResult {
  readonly ok: boolean; readonly reason?: string; readonly missingSlots?: readonly string[];
}

/**
 * Validates the 4-slot attribution contract (`actor`, `onBehalfOf`, `recordedBy`, `delegationRef`).
 * When `requireAllFourSlots` is true (e.g., human-gated approvals), every slot must be non-empty.
 */
export function validateAttributionEnvelope(
  envelope: Partial<AttributionEnvelope> | null | undefined,
  options: { readonly requireAllFourSlots?: boolean } = {},
): AttributionValidationResult {
  if (!envelope) {
    return {
      ok: false,
      reason: "缺少四格归属留痕信封（actor / onBehalfOf / recordedBy / delegationRef）",
      missingSlots: ["actorId", "onBehalfOf", "recordedBy", "delegationRef"],
    };
  }
  const missing: string[] = [];
  const actorId = typeof envelope.actorId === "string" ? envelope.actorId.trim() : "";
  const recordedBy = typeof envelope.recordedBy === "string" ? envelope.recordedBy.trim() : "";
  const onBehalfOf = typeof envelope.onBehalfOf === "string" ? envelope.onBehalfOf.trim() : "";
  const delegationRef = typeof envelope.delegationRef === "string" ? envelope.delegationRef.trim() : "";
  if (!actorId) missing.push("actorId");
  if (!recordedBy) missing.push("recordedBy");
  if (options.requireAllFourSlots) {
    if (!onBehalfOf) missing.push("onBehalfOf");
    if (!delegationRef) missing.push("delegationRef");
  }
  if (envelope.actorKind && envelope.actorKind !== "human" && /^human:/i.test(actorId)) {
    return { ok: false, reason: "检测到非人类主体伪造 human: 前缀身份，按安全策略拒绝" };
  }
  if (missing.length > 0) {
    return { ok: false, reason: `四格归属留痕缺失必填字段：${missing.join(", ")}`, missingSlots: missing };
  }
  return { ok: true };
}

/** Non-human principal prefixes: rejected by the human gate even when `actorKind` claims human. */
export const NON_HUMAN_ACTOR_ID_RE = /^(?:bot_|worker:|tool:|system$|plugin:|runtime:)/i;

export function resolveAttributionEnvelope(defaults: {
  readonly actorKind: ActorKind; readonly actorId: string; readonly recordedBy: string;
  readonly onBehalfOf?: string | null; readonly delegationRef?: string | null;
  readonly override?: Partial<AttributionEnvelope>;
}): AttributionEnvelope {
  const actorKind = defaults.override?.actorKind ?? defaults.actorKind;
  const actorId = (defaults.override?.actorId ?? defaults.actorId).trim() || "unknown";
  const recordedBy = (defaults.override?.recordedBy ?? defaults.recordedBy).trim() || "domain:engine";
  const onBehalfOf =
    defaults.override?.onBehalfOf !== undefined
      ? defaults.override.onBehalfOf
      : defaults.onBehalfOf !== undefined
        ? defaults.onBehalfOf
        : actorKind === "human"
          ? `human:${actorId.replace(/^human:/i, "")}`
          : null;
  const delegationRef =
    defaults.override?.delegationRef !== undefined
      ? defaults.override.delegationRef
      : (defaults.delegationRef ?? null);
  return { actorKind, actorId, onBehalfOf, recordedBy, delegationRef };
}

export interface HumanGateParams {
  readonly actorId?: string; readonly actorKind?: ActorKind;
  readonly humanApprovalVerified?: boolean; readonly attribution?: Partial<AttributionEnvelope>;
}

export interface HumanGateSpec {
  readonly action: string; readonly targetKind: string; readonly targetId: string;
  readonly denyMessage: string; readonly denyCode?: string; readonly recordedBy?: string;
  readonly delegationRef?: string; readonly defaultActorId?: string; readonly denyReason?: string;
  /** Legacy callers that returned POLICY_DENIED silently on incomplete attribution pass false. */
  readonly auditIncompleteAttribution?: boolean;
  /** Legacy compatibility: validate only actorId/recordedBy rather than all four slots. */
  readonly legacyAttributionSlots?: boolean;
  /** Legacy compatibility for gates that historically checked actorKind only; never use for new gates. */
  readonly legacyKindOnly?: boolean;
  /**
   * P0-08 O7 hard guard for new gates: even a stray `legacyKindOnly: true` may not weaken this
   * gate — NON_HUMAN_ACTOR_ID_RE and the recordedBy tool-channel check always apply.
   */
  readonly forbidLegacyKindOnly?: boolean;
  /** Return the deny decision without writing an audit row, e.g. before a caller's fallback decision. */
  readonly skipDenyAudit?: boolean;
}

export type HumanGateDecision =
  | { readonly ok: true; readonly attr: AttributionEnvelope }
  | { readonly ok: false; readonly result: DomainResult<never> };

/** Minimal audit sink needed by the gate; `SqliteStorage` / `StoragePort` satisfy it structurally. */
export interface HumanGateAuditSink {
  appendAudit(params: GovernanceAuditEntry): { readonly auditId: string };
}

/**
 * Single fail-closed human-gate primitive (R-07). A gate passes ONLY when:
 *  - the attribution is a real human AND the trusted transport explicitly asserted
 *    `humanApprovalVerified === true` (never inferred from `actorKind`);
 *  - the provenance is not a tool channel and the actor id is not a non-human principal;
 *  - all four attribution slots (actor / onBehalfOf / recordedBy / delegationRef) are complete.
 * Every rejection appends an immutable deny audit row and returns a typed DomainResult error.
 */
export function assertHumanGate(
  sink: HumanGateAuditSink,
  params: HumanGateParams,
  gate: HumanGateSpec,
): HumanGateDecision {
  const rawActorId =
    typeof params.actorId === "string" && params.actorId.trim().length > 0
      ? params.actorId.trim()
      : (gate.defaultActorId ?? "");
  const attr = resolveAttributionEnvelope({
    actorKind: params.actorKind ?? "human",
    actorId: rawActorId,
    recordedBy: gate.recordedBy ?? "panel:human_gate",
    delegationRef: gate.delegationRef ?? `human_gate:${gate.action}`,
    override: params.attribution,
  });
  const attrCheck = validateAttributionEnvelope(attr, {
    requireAllFourSlots: gate.legacyAttributionSlots !== true,
  });
  const humanVerified = params.humanApprovalVerified === true;
  const legacyKindBypass = gate.legacyKindOnly === true && gate.forbidLegacyKindOnly !== true;
  const denyCode = gate.denyCode ?? "HUMAN_GATE_REQUIRED";
  const deny = (code: string, message: string, auditReason: string): HumanGateDecision => {
    if (gate.skipDenyAudit !== true) {
      sink.appendAudit({
        actorKind: attr.actorKind, actorId: attr.actorId, action: gate.action,
        targetKind: gate.targetKind, targetId: gate.targetId, decision: "deny", reason: auditReason,
        traceId: nextId("trace"), onBehalfOf: attr.onBehalfOf, recordedBy: attr.recordedBy,
        delegationRef: attr.delegationRef,
      });
    }
    return { ok: false, result: errResult(code, message) };
  };
  if (
    attr.actorKind !== "human"
    || humanVerified !== true
    || rawActorId.length === 0
    || (!legacyKindBypass
      && (attr.recordedBy.startsWith("tool:") || NON_HUMAN_ACTOR_ID_RE.test(attr.actorId)))
  ) {
    return deny(denyCode, gate.denyMessage, gate.denyReason ?? gate.denyMessage);
  }
  if (!attrCheck.ok) {
    const reason = attrCheck.reason ?? "四格归属留痕校验失败";
    if (gate.auditIncompleteAttribution === false || gate.skipDenyAudit === true) {
      return { ok: false, result: errResult("POLICY_DENIED", reason) };
    }
    return deny("POLICY_DENIED", reason, `ATTRIBUTION_INCOMPLETE: ${reason}`);
  }
  return { ok: true, attr };
}

// ── Policy identity normalization (R-07) ───────────────────────────────────────────────────────
// Both the stored policy record and the evaluation input are normalized by these pure helpers, so
// whitespace / casing / legacy aliases can never cause an explicit DENY, restricted-tier block or
// L5 human gate to be skipped.

export interface PolicyIdentityInput {
  readonly actorKind?: unknown; readonly actorId?: unknown; readonly capability?: unknown;
  readonly scopeKind?: unknown; readonly scopeId?: unknown;
}

export interface NormalizedPolicyIdentity {
  readonly actorKind: string; readonly actorId: string; readonly capability: string;
  readonly scopeKind: string; readonly scopeId: string;
}

export interface PolicySubjectIdentity {
  readonly subjectKind?: unknown; readonly subjectId?: unknown; readonly capability?: unknown;
  readonly scopeKind?: unknown; readonly scopeId?: unknown;
}

export interface NormalizedPolicySubject {
  readonly subjectKind: string; readonly subjectId: string; readonly capability: string;
  readonly scopeKind: string; readonly scopeId: string;
}

function canonicalActorKind(value: unknown): string {
  const kind = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (kind === "owner" || kind === "user") return "human";
  return kind;
}

function canonicalCapability(value: unknown): string {
  // Capability names are dot-delimited identifiers. Drop all whitespace so " executor . dispatch "
  // cannot evade the mutating/exec regex or the human-gated capability set.
  return typeof value === "string"
    ? value.replace(/[\s\u0000-\u001f\u007f]+/g, "").toLowerCase()
    : "";
}

function canonicalScopeKind(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function canonicalScopeId(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function canonicalActorId(value: unknown, actorKind: string): string {
  let id = typeof value === "string" ? value.trim().toLowerCase() : "";
  // `human:owner` and `owner` are the same verified human identity for policy matching.
  if (actorKind === "human" || actorKind === "principal") {
    id = id.replace(/^human:/, "");
  }
  return id;
}

/** Normalizes the evaluation input once; identity fields only, all other input fields pass through. */
export function normalizePolicyInput<T extends PolicyIdentityInput>(
  input: T,
): Omit<T, keyof PolicyIdentityInput> & NormalizedPolicyIdentity {
  const actorKind = canonicalActorKind(input.actorKind);
  return {
    ...input,
    actorKind,
    actorId: canonicalActorId(input.actorId, actorKind),
    capability: canonicalCapability(input.capability),
    scopeKind: canonicalScopeKind(input.scopeKind),
    scopeId: canonicalScopeId(input.scopeId),
  };
}

/** Normalizes a stored policy's identity fields exactly once. */
export function normalizePolicySubject(policy: PolicySubjectIdentity): NormalizedPolicySubject {
  const subjectKind = canonicalActorKind(policy.subjectKind);
  return {
    subjectKind,
    subjectId: canonicalActorId(policy.subjectId, subjectKind),
    capability: canonicalCapability(policy.capability),
    scopeKind: canonicalScopeKind(policy.scopeKind),
    scopeId: canonicalScopeId(policy.scopeId),
  };
}

// ── Audited control transactions ───────────────────────────────────────────────────────────────

export interface GovernanceControlStorage {
  runControlTx<T>(fn: () => T): T;
  appendEvent(params: GovernanceEventEntry): { readonly eventId: string };
  appendAudit(params: GovernanceAuditEntry): { readonly auditId: string };
}

export interface AuditedControlOutcome {
  readonly action: string; readonly targetKind: string; readonly targetId: string;
  readonly reason: string; readonly decision?: "allow" | "deny";
}

export interface AuditedControlEvent {
  readonly type: string; readonly subject: { readonly kind: string; readonly id: string };
  readonly payload: Readonly<Record<string, unknown>>;
  readonly refs: ReadonlyArray<{ readonly kind: string; readonly id: string }>;
}

export interface AuditedControlSpec<T> {
  readonly attr: AttributionEnvelope;
  readonly audit: (result: T) => AuditedControlOutcome;
  readonly event?: (result: T) => AuditedControlEvent;
  /** Multiple hash-chained events for one transaction (all share the trace); `eventId` is the first. */
  readonly events?: (result: T) => readonly AuditedControlEvent[];
  /** Extra four-slot audit rows appended after `audit`, with the same traceId/eventId. */
  readonly additionalAudits?: (
    result: T, eventId: string | null, traceId: string,
  ) => readonly AuditedControlOutcome[];
}

/**
 * Business write + optional hash-chained event + four-slot audit in ONE control transaction.
 * `work` returning null is a business no-op (no event, no audit). Any thrown error aborts the
 * transaction and propagates to the caller's existing error mapping unchanged.
 */
export function runAuditedControlTx<T extends NonNullable<unknown>>(
  storage: GovernanceControlStorage, spec: AuditedControlSpec<T>, work: () => T,
): T;
export function runAuditedControlTx<T extends NonNullable<unknown>>(
  storage: GovernanceControlStorage, spec: AuditedControlSpec<T>, work: () => T | null,
): T | null;
export function runAuditedControlTx<T extends NonNullable<unknown>>(
  storage: GovernanceControlStorage, spec: AuditedControlSpec<T>, work: () => T | null,
): T | null {
  return storage.runControlTx(() => {
    const result = work();
    if (result === null) return null;
    const traceId = nextId("trace");
    const audit = spec.audit(result);
    const events = spec.events?.(result) ?? (spec.event ? [spec.event(result)] : []);
    let eventId: string | null = null;
    for (const event of events) {
      const written = storage.appendEvent({
        type: event.type, actor: { kind: spec.attr.actorKind, id: spec.attr.actorId },
        subject: event.subject, payload: event.payload, refs: event.refs, traceId,
      }).eventId;
      if (eventId === null) eventId = written;
    }
    const audits = [audit, ...(spec.additionalAudits?.(result, eventId, traceId) ?? [])];
    for (const a of audits) {
      storage.appendAudit({
        actorKind: spec.attr.actorKind, actorId: spec.attr.actorId, action: a.action,
        targetKind: a.targetKind, targetId: a.targetId, decision: a.decision ?? "allow",
        reason: a.reason, traceId, ...(eventId !== null ? { eventId } : {}),
        onBehalfOf: spec.attr.onBehalfOf, recordedBy: spec.attr.recordedBy,
        delegationRef: spec.attr.delegationRef,
      });
    }
    return result;
  });
}

// ── Path safety primitive ──────────────────────────────────────────────────────────────────────

/**
 * Returns true if the raw path contains NUL bytes or any `..` parent-traversal path segment
 * across either `/` or `\` separators. Trailing dots/spaces are stripped by Win32 path parsing
 * (`".. "` resolves to the parent directory), so they are checked on the canonical segment too.
 */
export function hasPathTraversal(raw: string): boolean {
  if (typeof raw !== "string") return false;
  if (raw.includes("\0")) return true;
  return raw.split(/[\\/]+/).some((seg) => {
    // Win32 trims trailing spaces/dots, so ".. ", "...", ".. ." all resolve to a parent segment.
    if (!/^[. ]+$/.test(seg)) return seg === "..";
    return (seg.match(/\./g)?.length ?? 0) >= 2;
  });
}

// ── Secret-key redaction primitive (event + audit payload sanitization) ───────────────────────

export const SECRET_KEY_NAMES: ReadonlySet<string> = new Set([
  "token", "secret", "password", "passwd", "api_key", "apikey", "access_token", "refresh_token",
  "private_key", "authorization", "bearer", "cookie", "credential", "credentials",
]);

const SECRET_KEY_PATTERN =
  /secret|token|password|passwd|api[_-]?key|private[_-]?key|credential|authorization|bearer|cookie/i;

function redactSecretsInner(value: unknown, seen: WeakSet<object>): unknown {
  if (value === null || value === undefined || typeof value !== "object") return value;
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => redactSecretsInner(item, seen));
    }
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_KEY_NAMES.has(key.toLowerCase()) || SECRET_KEY_PATTERN.test(key)) {
        out[key] = "[REDACTED]";
      } else {
        out[key] = redactSecretsInner(val, seen);
      }
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

export function redactSecrets<T>(value: T): T {
  return redactSecretsInner(value, new WeakSet<object>()) as T;
}
