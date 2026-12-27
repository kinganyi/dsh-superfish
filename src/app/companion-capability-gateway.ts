/**
 * Companion capability Gateway (Phase II P3) — host-internal, read-only, zero-egress execution.
 *
 * This is NOT a model tool loop and is not callable by a model, the client or desktop presence.
 * Trusted host code constructs it and can call three separate entrypoints:
 *   - `execute(capabilityId, { scope, now? })`: automatic decision only. `auto_allowed` executes
 *     with the `AUTO_ALLOWED` audit marker; an `owner_confirm` decision stays `approval_required`.
 *   - `executeOwnerConfirmed(capabilityId, { scope, now?, ownerConfirmed: true })`: the explicit
 *     owner-confirmed single read-only execution channel. It is only called by the
 *     owner-authenticated host route `POST .../tool-capabilities/owner/invoke-readonly` after the
 *     owner pressed the explicit confirmation control. It executes only safe read-only manifests
 *     (read + idempotent + none_read + productionReady + enabled + host_gateway) whose live owner
 *     config is enabled, unexpired and allows the exact requested scope — even when allowAuto is
 *     false — and audits its `started` / `executed` rows with `OWNER_CONFIRMED`. A forged
 *     `ownerConfirmed` key on `execute()` is still invalid; absent/wrong evidence on
 *     `executeOwnerConfirmed()` is invalid before any audit write.
 *   - `executeWithOwnerGrant(capabilityId, { scope, grantId, callId?, agentId?, sessionId?,
 *     ownerId?, now? })`: host-only single-use owner grant channel. It requires a grant minted
 *     by CompanionCapabilityGrantStore.issue() and atomically redeemed for the exact capability,
 *     scope and optional bindings before `started`/handler; audit rows carry `OWNER_GRANT` and
 *     success reports `executedVia: "owner_grant"`. Never a route or model tool.
 *
 * Fail-closed rules, in order:
 *   1. Request shape, capability id and clock are validated (invalid requests write nothing).
 *   2. The capability must exist in the registry and `resolveCapabilityPolicy` is consulted for
 *      the exact requested scope and UTC instant (no wildcards, no implicit scopes).
 *   3. `deny` is audited as `denied` and never reaches a handler.
 *   4. Only a read + idempotent + none_read + productionReady + enabled manifest with a
 *      host_gateway provider can ever proceed. `execute()` additionally requires the explicit
 *      owner `auto_allowed` decision (otherwise it audits `approval_required` and returns without
 *      running a handler). `executeOwnerConfirmed()` requires the explicit `ownerConfirmed: true`
 *      evidence plus a live enabled/unexpired/exact-scope owner config, and records its own
 *      `OWNER_CONFIRMED` marker. Unsafe risk classes/effects and missing handlers are denied with
 *      zero handler calls.
 *   5. If the owner configured a budget, executions started within the sliding window
 *      (now - windowSeconds, now] are counted from append-only audit (`executed` only). Reaching the
 *      limit writes a single `budget_exceeded` audit and runs no handler.
 *   6. Before the handler runs, a `started` audit row is appended. If that write fails the handler
 *      is NOT called. The handler is called exactly once, never retried. Success appends an
 *      `executed` row with only a SHA-256 digest and byte count of the validated safe output
 *      (`reason_code` `AUTO_ALLOWED` for `execute()`, `OWNER_CONFIRMED` for the owner-confirmed
 *      channel);
 *      failure/rejected output appends an `error` row and returns a fixed error without copying
 *      handler error text. If the terminal audit write fails, no output is returned.
 *   7. Output must be a plain object with only whitelisted safe keys (`service`, `companion`,
 *      `status`, `readOnly`, `version`), primitive values, no secret-like text, at most 4096
 *      UTF-8 bytes of canonical JSON. No raw output is ever stored in audit rows or returned on an
 *      error path.
 */
import {
  COMPANION_CAPABILITY_INVOCATION_LIMITS,
  type AppendCompanionCapabilityInvocationInput,
  type CompanionCapabilityInvocationOutcome,
  type CompanionCapabilityInvocationReasonCode,
  type CompanionCapabilityInvocationRecord,
} from "../domain/companion-capability-invocation.ts";
import {
  COMPANION_CAPABILITY_LIMITS as CAPABILITY_LIMITS,
  type CompanionCapabilityManifest,
  type CompanionCapabilityPolicyDecision,
} from "../domain/companion-capability-registry.ts";
import { errResult, okResult, type DomainResult } from "../domain/types.ts";
import { sha256Hex } from "../domain/hashing.ts";
import { canonicalJson } from "../domain/events-hashchain.ts";
import { nextId } from "../domain/ids.ts";
import type { CompanionCapabilityInvocationStore } from "../storage/companion-capability-invocation-store.ts";
import { CompanionCapabilityInvocationStore as InvocationStore } from "../storage/companion-capability-invocation-store.ts";
import type { CompanionCapabilityGrantStore } from "../storage/companion-capability-grant-store.ts";
import { CompanionCapabilityGrantStore as GrantStore } from "../storage/companion-capability-grant-store.ts";
import type { CompanionCapabilityRegistryStore } from "../storage/companion-capability-registry-store.ts";
import { storeDatabaseOf } from "../storage/store-database.ts";
import { insertAuditRowSql } from "../storage/approval-ticket-store.ts";
import { BudgetReservationLedger } from "./capabilities/budget-reservation.ts";

export type CompanionCapabilityHandler = (args?: unknown) => unknown | Promise<unknown>;

export type ToolPolicyPdpDecision =
  | { readonly kind: "allow_policy"; readonly policyId: string; readonly policyVersion: number }
  | { readonly kind: "ask_owner"; readonly humanGateLevel: string }
  | { readonly kind: "deny"; readonly reasonCode: string; readonly humanMessage: string };

export interface ToolPolicyCallContext {
  readonly policyDecision: CompanionCapabilityPolicyDecision;
  readonly scope: string;
  readonly policyId?: string;
  readonly policyVersion?: number;
  readonly pdp?: ToolPolicyPdpRegistry;
  readonly humanGateLevel?: string;
}

/**
 * Hardcoded PDP risk floor: only safe read + idempotent + none_read + host_gateway + floor
 * `auto_allowed_candidate` manifests are ever eligible for `allow_policy`. `write` / `egress` /
 * `execute` / `destructive` or credential-reveal capabilities always fall through to `ask_owner`
 * even if an upstream config requested `auto_allowed`.
 */
export function isAllowPolicyEligibleManifest(manifest: Pick<
  CompanionCapabilityManifest,
  "enabled" | "productionReady" | "toolProvider" | "riskClass" | "idempotent" | "effectKind" | "riskFloor"
>): boolean {
  return manifest.enabled === true
    && manifest.productionReady === true
    && manifest.toolProvider === "host_gateway"
    && manifest.riskClass === "read"
    && manifest.idempotent === true
    && manifest.effectKind === "none_read"
    && manifest.riskFloor === "auto_allowed_candidate";
}

/**
 * In-memory PDP policy registry for explicit allow_policy records and immediate revocation.
 * Revocation is checked live on every `evaluateToolPolicy` / `authorizeAndExecute` call.
 */
export class ToolPolicyPdpRegistry {
  private readonly policies = new Map<string, { readonly capabilityId: string; readonly scope: string; readonly policyVersion: number }>();
  private readonly revoked = new Set<string>();

  registerAllowPolicy(input: {
    readonly policyId: string;
    readonly policyVersion: number;
    readonly manifest: Pick<CompanionCapabilityManifest, "id" | "enabled" | "productionReady" | "toolProvider" | "riskClass" | "idempotent" | "effectKind" | "riskFloor">;
    readonly scope: string;
  }): boolean {
    if (!isAllowPolicyEligibleManifest(input.manifest)) return false;
    if (typeof input.policyId !== "string" || input.policyId.length === 0) return false;
    this.policies.set(input.policyId, {
      capabilityId: input.manifest.id,
      scope: input.scope,
      policyVersion: input.policyVersion,
    });
    return true;
  }

  revokePolicy(policyId: string): void {
    if (typeof policyId === "string" && policyId.length > 0) this.revoked.add(policyId);
  }

  isRevoked(policyId: string): boolean {
    return this.revoked.has(policyId);
  }

  activePolicyFor(capabilityId: string, scope: string, policyId?: string): { policyId: string; policyVersion: number } | null {
    for (const [id, rec] of this.policies) {
      if (this.revoked.has(id)) continue;
      if (policyId !== undefined && id !== policyId) continue;
      if (rec.capabilityId === capabilityId && rec.scope === scope) {
        return { policyId: id, policyVersion: rec.policyVersion };
      }
    }
    return null;
  }
}

/** Single pure PDP decision function. Never executes a handler and never trusts model arguments. */
export function evaluateToolPolicy(
  manifest: Pick<CompanionCapabilityManifest, "id" | "enabled" | "productionReady" | "toolProvider" | "riskClass" | "idempotent" | "effectKind" | "riskFloor"> | null,
  callContext: ToolPolicyCallContext,
): ToolPolicyPdpDecision {
  if (!manifest || !callContext || !callContext.policyDecision) {
    return { kind: "deny", reasonCode: "POLICY_UNAVAILABLE", humanMessage: "策略暂不可用，已拒绝执行。" };
  }
  const pd = callContext.policyDecision;
  if (pd.outcome === "deny") {
    return { kind: "deny", reasonCode: pd.reasonCode, humanMessage: "能力访问策略拒绝执行。" };
  }
  const derivedPolicyId = callContext.policyId ?? `cap_policy_${manifest.id}_${pd.configVersion}`;
  const derivedVersion = callContext.policyVersion ?? pd.configVersion ?? 1;
  if (callContext.pdp?.isRevoked(derivedPolicyId)) {
    return { kind: "ask_owner", humanGateLevel: callContext.humanGateLevel ?? "owner_confirm" };
  }
  if (!isAllowPolicyEligibleManifest(manifest)) {
    return { kind: "ask_owner", humanGateLevel: callContext.humanGateLevel ?? "owner_confirm" };
  }
  if (pd.outcome === "auto_allowed" && pd.autoAllowed === true) {
    return { kind: "allow_policy", policyId: derivedPolicyId, policyVersion: derivedVersion };
  }
  const registered = callContext.pdp?.activePolicyFor(manifest.id, callContext.scope, callContext.policyId);
  if (registered) {
    return { kind: "allow_policy", policyId: registered.policyId, policyVersion: registered.policyVersion };
  }
  return { kind: "ask_owner", humanGateLevel: callContext.humanGateLevel ?? "owner_confirm" };
}

export interface CompanionCapabilityGatewayOptions {
  readonly registryStore: CompanionCapabilityRegistryStore;
  /**
   * Optional; when omitted the Gateway opens an InvocationStore on the registry store's SQLite
   * handle (available only for the concrete registry store, not wrappers/fakes).
   */
  readonly invocationsStore?: CompanionCapabilityInvocationStore;
  /**
   * Optional; when omitted the Gateway opens a CompanionCapabilityGrantStore on the registry
   * store's SQLite handle. Only `executeWithOwnerGrant()` uses it; the existing entrypoints never
   * issue or consume a grant.
   */
  readonly grantsStore?: CompanionCapabilityGrantStore;
  /** Trusted host handler map keyed by capability stableKey or capability id. */
  readonly handlers: Readonly<Record<string, CompanionCapabilityHandler>>;
  /** Optional PDP registry consulted by `authorizeAndExecute` for revocation checks. */
  readonly pdp?: ToolPolicyPdpRegistry;
  /** ISO clock used for policy expiry, budget windows and audit timestamps. Injectable for tests. */
  readonly now?: () => string;
  /** Monotonic-ish millisecond clock for durationMs measurement. Injectable for tests. */
  readonly monotonicNowMs?: () => number;
  /**
   * Optional shared in-process budget reservation ledger (W2-B K4). When omitted the gateway
   * creates a private ledger over the same `now` clock. Sharing the instance across gateways in
   * one process lets their concurrent admissions see each other's active seats.
   */
  readonly budgetReservations?: BudgetReservationLedger;
}

export interface CompanionCapabilityExecuteOptions {
  /** Exact requested scope; empty or wildcard values never match a configured scope. */
  readonly scope: string;
  /** Optional explicit UTC instant for policy expiry and budget accounting. */
  readonly now?: string;
}

/**
 * Options for the host-internal owner-confirmed read-only channel. `ownerConfirmed: true` is
 * explicit confirmation evidence: the gateway rejects requests without it before any audit write.
 * Only the owner-authenticated host route maps a body `confirm: true` to this evidence.
 */
export interface CompanionCapabilityOwnerConfirmedExecuteOptions {
  /** Exact requested scope; must be one of the live owner config's allowedScopes. */
  readonly scope: string;
  /** Optional explicit UTC instant for policy expiry and budget accounting (tests only). */
  readonly now?: string;
  /** Fixed explicit evidence; never read from a model, capability args or an unauthenticated body. */
  readonly ownerConfirmed: true;
}

/**
 * Options for the host-internal, single-use owner-grant read-only channel. `grantId` is the
 * plaintext token returned once by CompanionCapabilityGrantStore.issue(); it is a bearer-like
 * secret, so only host-trusted code (never a model, a capability argument, an HTTP body or a
 * generic plugin) may pass it here. Optional ids narrow the store-side binding check and must
 * match the values bound at issue time. `ownerConfirmed` is NOT accepted on this entrypoint.
 */
export interface CompanionCapabilityOwnerGrantExecuteOptions {
  /** Exact requested scope; must be one of the live owner config's allowedScopes. */
  readonly scope: string;
  /** Plaintext single-use grant token returned by issue(); never logged or stored in audit. */
  readonly grantId: string;
  readonly callId?: string;
  readonly agentId?: string;
  readonly sessionId?: string;
  /** Optional expected owner id; never a privilege (the grant row also binds owner). */
  readonly ownerId?: string;
  /** Optional explicit UTC instant for policy expiry, grant expiry and budget accounting. */
  readonly now?: string;
}

/**
 * Options for the host-internal ticket-authorized read-only channel. The persistent ticket
 * execution pump calls it after an owner-approved approval ticket was atomically consumed and
 * its command claimed. `args` is the persisted ticket argument value (digest-bound to the
 * ticket action digest before the pump dispatches it); omitted means `{}`.
 */
export interface CompanionCapabilityTicketExecuteOptions {
  /** Exact requested scope; must be one of the live owner config's allowedScopes. */
  readonly scope: string;
  /** Persisted ticket arguments (the approval ticket action digest binds them). */
  readonly args?: unknown;
  /** Optional explicit UTC instant for policy expiry and budget accounting. */
  readonly now?: string;
}

/** Safe output whitelist shared by the validator, DTO and tests. */
export const COMPANION_CAPABILITY_OUTPUT_ALLOWED_KEYS = Object.freeze([
  "service", "companion", "status", "readOnly", "version",
] as const);

export interface CompanionCapabilityGatewayOutput {
  readonly service: "superfish";
  readonly companion?: string;
  readonly status?: string;
  readonly readOnly: true;
  readonly version?: string;
}

export interface CompanionCapabilityGatewayExecuted {
  readonly outcome: "executed";
  readonly output: CompanionCapabilityGatewayOutput;
  readonly auditId: string;
  readonly durationMs: number;
  /** Which host-internal channel executed: automatic policy or the explicit owner confirmation. */
  readonly executedVia: "auto_allowed" | "owner_confirmed" | "owner_grant";
}

export interface CompanionCapabilityGatewayApprovalRequired {
  readonly outcome: "approval_required";
  readonly auditId: string;
  readonly durationMs: number;
}

export type CompanionCapabilityGatewayData =
  | CompanionCapabilityGatewayExecuted
  | CompanionCapabilityGatewayApprovalRequired;

export const COMPANION_CAPABILITY_GATEWAY_MESSAGES = Object.freeze({
  CAPABILITY_INVALID: "能力调用请求无效。",
  CAPABILITY_NOT_FOUND: "没有找到这个工具能力。",
  CAPABILITY_DENIED: "能力访问策略拒绝执行。",
  CAPABILITY_UNSUPPORTED: "该能力不支持在当前宿主只读通道中执行。",
  CAPABILITY_BUDGET_EXCEEDED: "该能力的调用预算已用尽，请稍后再试。",
  CAPABILITY_EXECUTION_FAILED: "能力执行失败，未返回结果。",
  CAPABILITY_OUTPUT_REJECTED: "能力输出不符合安全约束，已丢弃。",
  CAPABILITY_AUDIT_FAILED: "能力调用审计写入失败，未执行或未返回结果。",
});

/** Fixed digest of the empty argument object; the Gateway accepts no capability arguments. */
export const COMPANION_CAPABILITY_EMPTY_ARGS_DIGEST = sha256Hex("{}");

const CAPABILITY_ID_RE = /^cp_[A-Za-z0-9_-]{1,125}$/;
const GRANT_ID_RE = /^grt_[A-Za-z0-9_-]{1,124}$/;
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const CONTROL_RE = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/u;
const SECRET_SHAPES: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{4,}\b/,
  /\bBearer\s+\S{3,}/i,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{8,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{8,}\b/i,
  /\bAKIA[0-9A-Z]{12,}\b/,
  /(?:access[_-]?token|refresh[_-]?token|api[_-]?key|client[_-]?secret|password|passwd|secret)\s*[:=]/i,
];
const MAX_FIELD_LENGTH: Readonly<Record<string, number>> = Object.freeze({
  companion: 64,
  status: 64,
  version: 128,
});
const OWNER_GRANT_DENIAL_REASONS: Readonly<Record<string, CompanionCapabilityInvocationReasonCode>> = Object.freeze({
  GRANT_NOT_FOUND: "OWNER_GRANT_NOT_FOUND",
  GRANT_EXPIRED: "OWNER_GRANT_EXPIRED",
  GRANT_ALREADY_CONSUMED: "OWNER_GRANT_ALREADY_CONSUMED",
  GRANT_BINDING_MISMATCH: "OWNER_GRANT_BINDING_MISMATCH",
  GRANT_CUTOVER_CLOSED: "OWNER_GRANT_ALREADY_CONSUMED",
});

type ValidationResult =
  | {
      readonly ok: true;
      readonly output: CompanionCapabilityGatewayOutput;
      readonly canonical: string;
      readonly digest: string;
      readonly bytes: number;
    }
  | { readonly ok: false; readonly reasonCode: "OUTPUT_INVALID" | "OUTPUT_TOO_LARGE" };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function parseIso(value: unknown): { readonly iso: string; readonly ms: number } | null {
  if (typeof value !== "string" || value.length === 0 || value.length > 64 || !value.isWellFormed()
    || CONTROL_RE.test(value) || !ISO_TIMESTAMP.test(value)) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  try {
    return { iso: new Date(ms).toISOString(), ms };
  } catch {
    return null;
  }
}

function utf8Length(text: string): number {
  return new TextEncoder().encode(text).length;
}

function canonicalOutputJson(output: Readonly<Record<string, string | boolean>>): string {
  const keys = Object.keys(output).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${JSON.stringify(output[key])}`).join(",")}}`;
}

/**
 * Validate and copy a handler output. Never mutates or serialises non-whitelisted fields; unknown
 * keys are rejected before any output is hashed or returned.
 */
export function validateCompanionCapabilityOutput(raw: unknown): ValidationResult {
  if (!isPlainRecord(raw)) return { ok: false, reasonCode: "OUTPUT_INVALID" };
  const allowed = new Set<string>(COMPANION_CAPABILITY_OUTPUT_ALLOWED_KEYS);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) return { ok: false, reasonCode: "OUTPUT_INVALID" };
  }
  if (raw.service !== "superfish" || raw.readOnly !== true) return { ok: false, reasonCode: "OUTPUT_INVALID" };
  const clean: { service: "superfish"; companion?: string; status?: string; readOnly: true; version?: string } = {
    service: "superfish",
    readOnly: true,
  };
  for (const key of ["companion", "status", "version"] as const) {
    const value = raw[key];
    if (value === undefined) continue;
    if (typeof value !== "string") return { ok: false, reasonCode: "OUTPUT_INVALID" };
    clean[key] = value;
  }
  const canonical = canonicalOutputJson(clean);
  const bytes = utf8Length(canonical);
  if (bytes > COMPANION_CAPABILITY_INVOCATION_LIMITS.maxOutputBytes) {
    return { ok: false, reasonCode: "OUTPUT_TOO_LARGE" };
  }
  for (const key of ["companion", "status", "version"] as const) {
    const value = clean[key];
    if (value === undefined) continue;
    if (!value.isWellFormed() || CONTROL_RE.test(value) || value.trim().length === 0
      || value.length > MAX_FIELD_LENGTH[key]! || SECRET_SHAPES.some((pattern) => pattern.test(value))) {
      return { ok: false, reasonCode: "OUTPUT_INVALID" };
    }
  }
  return {
    ok: true,
    output: Object.freeze(clean),
    canonical,
    digest: sha256Hex(canonical),
    bytes,
  };
}

export class CompanionCapabilityGateway {
  private readonly registryStore: CompanionCapabilityRegistryStore;
  private readonly invocationsStore: CompanionCapabilityInvocationStore;
  private readonly grantsStore: CompanionCapabilityGrantStore | null;
  private readonly handlers: ReadonlyMap<string, CompanionCapabilityHandler>;
  private readonly now: () => string;
  private readonly monotonicNowMs: () => number;
  private readonly pdp: ToolPolicyPdpRegistry | undefined;
  /** Short, synchronous budget seat ledger; the slow handler never runs inside a lock. */
  private readonly budgetReservations: BudgetReservationLedger;

  constructor(options: CompanionCapabilityGatewayOptions) {
    if (!isPlainRecord(options)) throw new TypeError("CompanionCapabilityGateway options are required");
    const registry = options.registryStore as unknown;
    if (typeof registry !== "object" || registry === null
      || typeof (registry as CompanionCapabilityRegistryStore).getCapability !== "function"
      || typeof (registry as CompanionCapabilityRegistryStore).resolveCapabilityPolicy !== "function"
      || typeof (registry as CompanionCapabilityRegistryStore).getBinding !== "function") {
      throw new TypeError("CompanionCapabilityGateway requires a registry store");
    }
    if (options.now !== undefined && typeof options.now !== "function") throw new TypeError("now must be a function");
    if (options.monotonicNowMs !== undefined && typeof options.monotonicNowMs !== "function") {
      throw new TypeError("monotonicNowMs must be a function");
    }
    if (!isPlainRecord(options.handlers)) throw new TypeError("handlers must be a plain object");
    const handlers = new Map<string, CompanionCapabilityHandler>();
    for (const [key, value] of Object.entries(options.handlers)) {
      if (typeof value !== "function") throw new TypeError("every capability handler must be a function");
      if (key.length === 0 || key.length > CAPABILITY_LIMITS.stableKeyMaxChars) {
        throw new TypeError("capability handler key is invalid");
      }
      handlers.set(key, value);
    }
    this.registryStore = options.registryStore;
    this.handlers = handlers;
    this.now = options.now ?? (() => new Date().toISOString());
    this.monotonicNowMs = options.monotonicNowMs ?? (() => Date.now());
    this.pdp = options.pdp;
    this.budgetReservations = options.budgetReservations ?? new BudgetReservationLedger({
      now: () => {
        const parsed = Date.parse(this.now());
        return Number.isFinite(parsed) ? parsed : Date.now();
      },
    });
    const ownerId = options.registryStore.getBinding().ownerId;
    if (options.invocationsStore !== undefined) {
      const supplied = options.invocationsStore as unknown;
      if (typeof supplied !== "object" || supplied === null
        || typeof (supplied as CompanionCapabilityInvocationStore).append !== "function"
        || typeof (supplied as CompanionCapabilityInvocationStore).countExecutedInWindow !== "function"
        || typeof (supplied as CompanionCapabilityInvocationStore).getBinding !== "function") {
        throw new TypeError("invocationsStore is invalid");
      }
      const bound = options.invocationsStore.getBinding();
      if (!bound || bound.ownerId !== ownerId) {
        throw new TypeError("invocationsStore owner does not match the capability registry owner");
      }
      this.invocationsStore = options.invocationsStore;
    } else {
      const db = storeDatabaseOf(options.registryStore);
      if (!db) throw new TypeError("invocationsStore is required for a registry store without a bound SQLite handle");
      this.invocationsStore = new InvocationStore(db, { ownerId, now: this.now });
    }
    if (options.grantsStore !== undefined) {
      const supplied = options.grantsStore as unknown;
      if (typeof supplied !== "object" || supplied === null
        || typeof (supplied as CompanionCapabilityGrantStore).redeem !== "function"
        || typeof (supplied as CompanionCapabilityGrantStore).getBinding !== "function") {
        throw new TypeError("grantsStore is invalid");
      }
      const bound = options.grantsStore.getBinding();
      if (!bound || bound.ownerId !== ownerId) {
        throw new TypeError("grantsStore owner does not match the capability registry owner");
      }
      this.grantsStore = options.grantsStore;
    } else {
      // Optional wiring: existing entrypoints never call the grant store. When the registry
      // store carries a concrete SQLite handle, open the ledger beside the invocation store.
      const db = storeDatabaseOf(options.registryStore);
      this.grantsStore = db ? new GrantStore(db, { ownerId, now: this.now }) : null;
    }
  }

  private appendAudit(input: AppendCompanionCapabilityInvocationInput): CompanionCapabilityInvocationRecord | null {
    try {
      const result = this.invocationsStore.append(input);
      return result.ok ? result.data : null;
    } catch {
      return null;
    }
  }

  private endTimestamp(startIso: string, startMs: number): string {
    let endMs = startMs;
    try {
      const parsed = parseIso(this.now());
      if (parsed && parsed.ms > startMs) endMs = parsed.ms;
    } catch {
      /* keep the invocation start as the deterministic fallback */
    }
    return new Date(endMs).toISOString();
  }

  private measuredDuration(startMonoMs: number): number {
    let end = startMonoMs;
    try {
      end = this.monotonicNowMs();
    } catch {
      /* keep zero duration */
    }
    const elapsed = Number.isFinite(end) && Number.isFinite(startMonoMs) ? end - startMonoMs : 0;
    return Math.max(0, Math.min(COMPANION_CAPABILITY_INVOCATION_LIMITS.maxDurationMs, Math.round(elapsed)));
  }

  private singleDecision(input: {
    readonly capabilityId: string;
    readonly configVersion: number;
    readonly outcome: "denied" | "approval_required" | "budget_exceeded";
    readonly reasonCode: CompanionCapabilityInvocationReasonCode;
    readonly at: string;
  }): CompanionCapabilityInvocationRecord | null {
    return this.appendAudit({
      capabilityId: input.capabilityId,
      configVersion: input.configVersion,
      outcome: input.outcome,
      reasonCode: input.reasonCode,
      startedAt: input.at,
      endedAt: input.at,
      durationMs: 0,
      argsDigest: COMPANION_CAPABILITY_EMPTY_ARGS_DIGEST,
      resultDigest: null,
      resultBytes: null,
    });
  }

  private terminalErrorAudit(input: {
    readonly attemptId: string;
    readonly capabilityId: string;
    readonly configVersion: number;
    readonly reasonCode: "HANDLER_ERROR" | "OUTPUT_INVALID" | "OUTPUT_TOO_LARGE";
    readonly startedAt: string;
    readonly endedAt: string;
    readonly durationMs: number;
  }): CompanionCapabilityInvocationRecord | null {
    return this.appendAudit({
      attemptId: input.attemptId,
      capabilityId: input.capabilityId,
      configVersion: input.configVersion,
      outcome: "error",
      reasonCode: input.reasonCode,
      startedAt: input.startedAt,
      endedAt: input.endedAt,
      durationMs: input.durationMs,
      argsDigest: COMPANION_CAPABILITY_EMPTY_ARGS_DIGEST,
      resultDigest: null,
      resultBytes: null,
    });
  }

  private safeManifestForReadOnly(manifest: CompanionCapabilityManifest): boolean {
    return manifest.enabled === true
      && manifest.productionReady === true
      && manifest.toolProvider === "host_gateway"
      && manifest.riskClass === "read"
      && manifest.idempotent === true
      && manifest.effectKind === "none_read"
      && manifest.riskFloor === "auto_allowed_candidate";
  }

  private policyAllowsAutomaticExecution(decision: CompanionCapabilityPolicyDecision): boolean {
    return decision.outcome === "auto_allowed"
      && decision.autoAllowed === true
      && decision.approvalRequired === false
      && decision.enabled === true
      && decision.riskClass === "read"
      && decision.effectKind === "none_read"
      && decision.riskFloor === "auto_allowed_candidate";
  }

  /**
   * Owner-confirmed read-only gate: the manifest/handler checks and the policy resolver's exact
   * scope + live-config checks must already have passed. Both policy outcomes are executable here
   * (an enabled safe capability with allowAuto=false resolves to `owner_confirm`); `deny` never
   * reaches this gate. This predicate is intentionally narrower than "not deny": it also pins the
   * risk dimensions to the safe read-only trio.
   */
  private policyAllowsOwnerConfirmedReadOnly(decision: CompanionCapabilityPolicyDecision): boolean {
    return decision.enabled === true
      && decision.riskClass === "read"
      && decision.effectKind === "none_read"
      && decision.riskFloor === "auto_allowed_candidate"
      && (decision.outcome === "auto_allowed" || decision.outcome === "owner_confirm");
  }

  // W2-B K4: the old `withCapabilityQueue` promise chain was removed. It held a per-capability
  // lock across the whole handler await, so one slow handler blocked every later call of the same
  // capability (including an already-approved ticket). Admission is now a synchronous
  // budget-seat reservation inside `executeQueued` (see capabilities/budget-reservation.ts);
  // no lock is held while the handler runs.

  /**
   * Host-internal automatic execution entrypoint. Never exposed as an HTTP route or model tool and
   * never accepts owner-confirmation evidence. See the module header for the fail-closed ordering.
   */
  async execute(
    capabilityId: string,
    options: CompanionCapabilityExecuteOptions,
  ): Promise<DomainResult<CompanionCapabilityGatewayData>> {
    if (typeof capabilityId !== "string" || capabilityId.length > CAPABILITY_LIMITS.idMaxChars
      || !CAPABILITY_ID_RE.test(capabilityId)) {
      return errResult("CAPABILITY_INVALID", COMPANION_CAPABILITY_GATEWAY_MESSAGES.CAPABILITY_INVALID);
    }
    return this.executeQueued(capabilityId, options, "auto");
  }

  /**
   * Host-internal, explicit owner-confirmed single read-only execution channel. Only the
   * owner-authenticated tool-capabilities route calls this after the owner confirms; it is never
   * reachable from a model, a capability argument or an unauthenticated request.
   *
   * Unlike `execute()`, an `owner_confirm` policy decision (for example `allowAuto=false`) is
   * executable here because the owner has explicitly confirmed this single call. It still cannot
   * execute write / egress / execute / destructive / side-effecting capabilities, cannot bypass an
   * owner-disabled / missing / expired config or a wrong scope, and consumes the same sliding-window
   * budget. Its `started` and `executed` audit rows carry the `OWNER_CONFIRMED` marker.
   */
  async executeOwnerConfirmed(
    capabilityId: string,
    options: CompanionCapabilityOwnerConfirmedExecuteOptions,
  ): Promise<DomainResult<CompanionCapabilityGatewayExecuted>> {
    if (typeof capabilityId !== "string" || capabilityId.length > CAPABILITY_LIMITS.idMaxChars
      || !CAPABILITY_ID_RE.test(capabilityId)) {
      return errResult("CAPABILITY_INVALID", COMPANION_CAPABILITY_GATEWAY_MESSAGES.CAPABILITY_INVALID);
    }
    const result = await this.executeQueued(capabilityId, options, "owner_confirmed");
    if (!result.ok) return result;
    if (result.data.outcome !== "executed") {
      // The owner-confirmed channel never returns approval_required; fail closed if that changes.
      return errResult("CAPABILITY_UNSUPPORTED", COMPANION_CAPABILITY_GATEWAY_MESSAGES.CAPABILITY_UNSUPPORTED);
    }
    return okResult(result.data);
  }

  /**
   * Host-internal, single-use owner-grant read-only execution channel. Only host-trusted code
   * holding a grant token minted by CompanionCapabilityGrantStore.issue() may call this; there
   * is no HTTP route, model tool or capability argument path for it. The same safe read-only
   * gates, live owner policy, exact scope and shared sliding-window budget as
   * `executeOwnerConfirmed()` apply. In addition the grant must redeem atomically for this exact
   * capability / scope / optional call, agent and session bindings, before the `started` audit
   * and before the handler. Consumption is final: a later handler or audit failure never revives
   * the grant and the handler is never called twice. Its audit rows use the OWNER_GRANT marker
   * and its success DTO reports `executedVia: "owner_grant"`.
   */
  async executeWithOwnerGrant(
    capabilityId: string,
    options: CompanionCapabilityOwnerGrantExecuteOptions,
  ): Promise<DomainResult<CompanionCapabilityGatewayExecuted>> {
    if (typeof capabilityId !== "string" || capabilityId.length > CAPABILITY_LIMITS.idMaxChars
      || !CAPABILITY_ID_RE.test(capabilityId)) {
      return errResult("CAPABILITY_INVALID", COMPANION_CAPABILITY_GATEWAY_MESSAGES.CAPABILITY_INVALID);
    }
    const result = await this.executeQueued(capabilityId, options, "owner_grant");
    if (!result.ok) return result;
    if (result.data.outcome !== "executed") {
      return errResult("CAPABILITY_UNSUPPORTED", COMPANION_CAPABILITY_GATEWAY_MESSAGES.CAPABILITY_UNSUPPORTED);
    }
    return okResult(result.data);
  }

  /** Short alias for callers that name the channel by its audit marker. */
  async executeOwnerGranted(
    capabilityId: string,
    options: CompanionCapabilityOwnerGrantExecuteOptions,
  ): Promise<DomainResult<CompanionCapabilityGatewayExecuted>> {
    return this.executeWithOwnerGrant(capabilityId, options);
  }

  /**
   * Host-internal, ticket-authorized read-only execution channel. Called only by the persistent
   * capability execution pump after an owner-approved approval ticket was atomically consumed
   * and a durable execution command was enqueued. It applies the same safe read-only gates
   * (live owner policy, safe read-only manifest triple, shared sliding-window budget) as
   * `executeOwnerConfirmed()` and additionally runs the ticket's persisted arguments (`args`).
   * Its `started` / `executed` audit rows use the OWNER_GRANT provenance marker; the
   * signed ticket + command rows are the separate owner-decision record.
   */
  async executeTicketAuthorized(
    capabilityId: string,
    options: CompanionCapabilityTicketExecuteOptions,
  ): Promise<DomainResult<CompanionCapabilityGatewayExecuted>> {
    if (typeof capabilityId !== "string" || capabilityId.length > CAPABILITY_LIMITS.idMaxChars
      || !CAPABILITY_ID_RE.test(capabilityId)) {
      return errResult("CAPABILITY_INVALID", COMPANION_CAPABILITY_GATEWAY_MESSAGES.CAPABILITY_INVALID);
    }
    const result = await this.executeQueued(capabilityId, options, "ticket_authorized");
    if (!result.ok) return result;
    if (result.data.outcome !== "executed") {
      return errResult("CAPABILITY_UNSUPPORTED", COMPANION_CAPABILITY_GATEWAY_MESSAGES.CAPABILITY_UNSUPPORTED);
    }
    return okResult(result.data);
  }

  /**
   * Unified policy-gateway execution entry (`authorizeAndExecute`). Delegates the policy decision
   * exclusively to `evaluateToolPolicy` (PDP), never to caller-supplied flags:
   *  - `allow_policy` (safe read-only floor only, live and unrevoked) executes once with
   *    `policyId`/`policyVersion` recorded in `sf_audit` and an invocation audit row.
   *  - `ask_owner` returns `approval_required` without calling any handler.
   *  - `deny` returns `CAPABILITY_DENIED` without calling any handler.
   */
  async authorizeAndExecute(
    capabilityId: string,
    options: { readonly scope: string; readonly policyId?: string; readonly policyVersion?: number; readonly now?: string },
  ): Promise<DomainResult<CompanionCapabilityGatewayData>> {
    if (typeof capabilityId !== "string" || capabilityId.length > CAPABILITY_LIMITS.idMaxChars || !CAPABILITY_ID_RE.test(capabilityId)) {
      return errResult("CAPABILITY_INVALID", COMPANION_CAPABILITY_GATEWAY_MESSAGES.CAPABILITY_INVALID);
    }
    if (!isPlainRecord(options) || typeof options.scope !== "string" || options.scope.length > 256) {
      return errResult("CAPABILITY_INVALID", COMPANION_CAPABILITY_GATEWAY_MESSAGES.CAPABILITY_INVALID);
    }
    return (async () => {
      const atIso = options.now ?? this.now();
      const parsedAt = parseIso(atIso);
      if (!parsedAt) return errResult("CAPABILITY_INVALID", COMPANION_CAPABILITY_GATEWAY_MESSAGES.CAPABILITY_INVALID);
      const manifest = this.registryStore.getCapability(capabilityId);
      if (!manifest) return errResult("CAPABILITY_NOT_FOUND", COMPANION_CAPABILITY_GATEWAY_MESSAGES.CAPABILITY_NOT_FOUND);
      const decision = this.registryStore.resolveCapabilityPolicy(capabilityId, { scope: options.scope, now: parsedAt.iso });
      const pdpDecision = evaluateToolPolicy(manifest, {
        policyDecision: decision,
        scope: options.scope,
        ...(options.policyId !== undefined ? { policyId: options.policyId } : {}),
        ...(options.policyVersion !== undefined ? { policyVersion: options.policyVersion } : {}),
        ...(this.pdp !== undefined ? { pdp: this.pdp } : {}),
      });

      const db = storeDatabaseOf(this.registryStore);
      const effectivePolicyId = options.policyId ?? `cap_policy_${capabilityId}_${decision.configVersion}`;
      const effectivePolicyVersion = options.policyVersion ?? decision.configVersion;
      const writePolicyAudit = (verdict: string, policyId: string, policyVersion: number): void => {
        if (!db) return;
        try {
          insertAuditRowSql(db, {
            actorKind: "principal",
            actorId: "policy:pdp",
            action: "capability_authorize_and_execute",
            targetKind: "companion_capability",
            targetId: capabilityId,
            decision: verdict === "allow_policy" ? "allow" : "deny",
            reason: `policyId=${policyId};policyVersion=${String(policyVersion)};decision=${verdict}`,
            traceId: nextId("trace"),
            onBehalfOf: null,
            recordedBy: "runtime:pdp",
            delegationRef: `policy:${policyId}@${String(policyVersion)}`,
          }, parsedAt!.iso);
        } catch {
          // Audit insert failures must not silently grant execution; surfaced on allow below.
        }
      };

      if (pdpDecision.kind === "deny") {
        const deniedAudit = this.singleDecision({
          capabilityId,
          configVersion: decision.configVersion,
          outcome: "denied",
          reasonCode: (decision.reasonCode === "AUTO_ALLOWED" || decision.reasonCode === "OWNER_CONFIRM_REQUIRED"
            ? "DISABLED" : decision.reasonCode) as never,
          at: parsedAt.iso,
        });
        if (!deniedAudit) return errResult("CAPABILITY_AUDIT_FAILED", COMPANION_CAPABILITY_GATEWAY_MESSAGES.CAPABILITY_AUDIT_FAILED);
        return errResult("CAPABILITY_DENIED", COMPANION_CAPABILITY_GATEWAY_MESSAGES.CAPABILITY_DENIED, {
          auditId: deniedAudit.id,
          reasonCode: pdpDecision.reasonCode as never,
        });
      }
      if (pdpDecision.kind === "ask_owner") {
        // Never fall back to raw auto_allowed execution on an ask_owner decision (e.g. after revokePolicy).
        writePolicyAudit("ask_owner", effectivePolicyId, effectivePolicyVersion);
        const askAudit = this.singleDecision({
          capabilityId,
          configVersion: decision.configVersion,
          outcome: "approval_required",
          reasonCode: "OWNER_CONFIRM_REQUIRED",
          at: parsedAt.iso,
        });
        if (!askAudit) return errResult("CAPABILITY_AUDIT_FAILED", COMPANION_CAPABILITY_GATEWAY_MESSAGES.CAPABILITY_AUDIT_FAILED);
        return okResult({ outcome: "approval_required", auditId: askAudit.id, durationMs: 0 });
      }

      // allow_policy: re-verify manifest floor right before execution.
      if (!isAllowPolicyEligibleManifest(manifest)) {
        const askAudit = this.singleDecision({
          capabilityId,
          configVersion: decision.configVersion,
          outcome: "approval_required",
          reasonCode: "OWNER_CONFIRM_REQUIRED",
          at: parsedAt.iso,
        });
        if (!askAudit) return errResult("CAPABILITY_AUDIT_FAILED", COMPANION_CAPABILITY_GATEWAY_MESSAGES.CAPABILITY_AUDIT_FAILED);
        return okResult({ outcome: "approval_required", auditId: askAudit.id, durationMs: 0 });
      }
      const executed = await this.executeQueued(
        capabilityId,
        { scope: options.scope, now: parsedAt.iso },
        "allow_policy",
      );
      if (executed.ok && executed.data.outcome === "executed") {
        writePolicyAudit("allow_policy", pdpDecision.policyId, pdpDecision.policyVersion);
      }
      return executed;
    })();
  }

  private async executeQueued(
    capabilityId: string,
    options:
      | CompanionCapabilityExecuteOptions
      | CompanionCapabilityOwnerConfirmedExecuteOptions
      | CompanionCapabilityOwnerGrantExecuteOptions
      | CompanionCapabilityTicketExecuteOptions,
    mode: "auto" | "owner_confirmed" | "owner_grant" | "allow_policy" | "ticket_authorized",
  ): Promise<DomainResult<CompanionCapabilityGatewayData>> {
    const invalid = <T = never>(): DomainResult<T> =>
      errResult<T>("CAPABILITY_INVALID", COMPANION_CAPABILITY_GATEWAY_MESSAGES.CAPABILITY_INVALID);
    if (!isPlainRecord(options)) return invalid();
    const rawOptions = options as unknown as Record<string, unknown>;
    const allowedOptionKeys = new Set<string>(["scope", "now"]);
    if (mode === "owner_confirmed") allowedOptionKeys.add("ownerConfirmed");
    if (mode === "owner_grant") {
      for (const key of ["grantId", "callId", "agentId", "sessionId", "ownerId"]) allowedOptionKeys.add(key);
    }
    if (mode === "ticket_authorized") allowedOptionKeys.add("args");
    for (const key of Object.keys(rawOptions)) {
      if (!allowedOptionKeys.has(key)) return invalid();
    }
    if (mode === "owner_confirmed" && rawOptions.ownerConfirmed !== true) {
      return invalid();
    }
    if (mode === "owner_grant") {
      if (typeof rawOptions.grantId !== "string" || rawOptions.grantId.length > 128
        || !GRANT_ID_RE.test(rawOptions.grantId)) return invalid();
    }
    if (typeof rawOptions.scope !== "string" || rawOptions.scope.length > 256) return invalid();
    let ticketArgs: unknown;
    let auditArgsDigest: string = COMPANION_CAPABILITY_EMPTY_ARGS_DIGEST;
    if (mode === "ticket_authorized") {
      ticketArgs = rawOptions.args === undefined ? {} : rawOptions.args;
      try {
        auditArgsDigest = sha256Hex(canonicalJson(ticketArgs));
      } catch {
        return invalid();
      }
    }
    const rawNow = rawOptions.now === undefined ? this.now() : rawOptions.now;
    const start = parseIso(rawNow);
    if (!start) return invalid();

    let manifest: CompanionCapabilityManifest | null;
    let decision: CompanionCapabilityPolicyDecision;
    try {
      manifest = this.registryStore.getCapability(capabilityId);
      if (!manifest) {
        return errResult("CAPABILITY_NOT_FOUND", COMPANION_CAPABILITY_GATEWAY_MESSAGES.CAPABILITY_NOT_FOUND);
      }
      decision = this.registryStore.resolveCapabilityPolicy(capabilityId, {
        scope: rawOptions.scope as string,
        now: start.iso,
      });
    } catch {
      return invalid();
    }

    const auditFailed = <T = never>(): DomainResult<T> =>
      errResult<T>("CAPABILITY_AUDIT_FAILED", COMPANION_CAPABILITY_GATEWAY_MESSAGES.CAPABILITY_AUDIT_FAILED);

    // 3. Policy deny: audited as denied, no handler.
    if (decision.outcome === "deny") {
      const audit = this.singleDecision({
        capabilityId,
        configVersion: decision.configVersion,
        outcome: "denied",
        reasonCode: decision.reasonCode,
        at: start.iso,
      });
      if (!audit) return auditFailed();
      return errResult("CAPABILITY_DENIED", COMPANION_CAPABILITY_GATEWAY_MESSAGES.CAPABILITY_DENIED, {
        reasonCode: decision.reasonCode,
        auditId: audit.id,
      });
    }

    // 4a. Only safe read-only manifests can ever be executed by this Gateway.
    if (!this.safeManifestForReadOnly(manifest)) {
      const audit = this.singleDecision({
        capabilityId,
        configVersion: decision.configVersion,
        outcome: "denied",
        reasonCode: "UNSUPPORTED_CAPABILITY",
        at: start.iso,
      });
      if (!audit) return auditFailed();
      return errResult("CAPABILITY_UNSUPPORTED", COMPANION_CAPABILITY_GATEWAY_MESSAGES.CAPABILITY_UNSUPPORTED, {
        reasonCode: "UNSUPPORTED_CAPABILITY",
        auditId: audit.id,
      });
    }

    const handler = this.handlers.get(manifest.stableKey) ?? this.handlers.get(manifest.id);
    if (!handler) {
      const audit = this.singleDecision({
        capabilityId,
        configVersion: decision.configVersion,
        outcome: "denied",
        reasonCode: "HANDLER_NOT_FOUND",
        at: start.iso,
      });
      if (!audit) return auditFailed();
      return errResult("CAPABILITY_UNSUPPORTED", COMPANION_CAPABILITY_GATEWAY_MESSAGES.CAPABILITY_UNSUPPORTED, {
        reasonCode: "HANDLER_NOT_FOUND",
        auditId: audit.id,
      });
    }

    // 4b. Automatic path: only an explicit auto_allowed decision executes; owner_confirm remains a
    // hard stop (approval_required, zero handler).
    // O3: `ownerConfirmed:true` is NOT owner-gate evidence for an owner_confirm decision anymore.
    // The boolean-only owner-confirmed channel may only run an already-auto_allowed decision.
    // Owner-grant and ticket-authorized channels keep the broad owner-confirm allowance because
    // their single-use grant / ticket is the actual authority.
    if (mode === "auto" || mode === "allow_policy") {
      if (mode === "auto" && !this.policyAllowsAutomaticExecution(decision)) {
        const audit = this.singleDecision({
          capabilityId,
          configVersion: decision.configVersion,
          outcome: "approval_required",
          reasonCode: "OWNER_CONFIRM_REQUIRED",
          at: start.iso,
        });
        if (!audit) return auditFailed();
        return okResult({
          outcome: "approval_required",
          auditId: audit.id,
          durationMs: 0,
        });
      }
    } else if (mode === "owner_confirmed" && decision.outcome !== "auto_allowed") {
      const audit = this.singleDecision({
        capabilityId,
        configVersion: decision.configVersion,
        outcome: "denied",
        reasonCode: "UNSUPPORTED_CAPABILITY",
        at: start.iso,
      });
      if (!audit) return auditFailed();
      return errResult("CAPABILITY_UNSUPPORTED", COMPANION_CAPABILITY_GATEWAY_MESSAGES.CAPABILITY_UNSUPPORTED, {
        reasonCode: "UNSUPPORTED_CAPABILITY",
        auditId: audit.id,
      });
    } else if (!this.policyAllowsOwnerConfirmedReadOnly(decision)) {
      // Defense in depth: an unexpected/non-read policy decision is denied with zero handler.
      const audit = this.singleDecision({
        capabilityId,
        configVersion: decision.configVersion,
        outcome: "denied",
        reasonCode: "UNSUPPORTED_CAPABILITY",
        at: start.iso,
      });
      if (!audit) return auditFailed();
      return errResult("CAPABILITY_UNSUPPORTED", COMPANION_CAPABILITY_GATEWAY_MESSAGES.CAPABILITY_UNSUPPORTED, {
        reasonCode: "UNSUPPORTED_CAPABILITY",
        auditId: audit.id,
      });
    }

    const executionReason: CompanionCapabilityInvocationReasonCode =
      mode === "owner_grant" || mode === "ticket_authorized" ? "OWNER_GRANT"
        : mode === "owner_confirmed" ? "OWNER_CONFIRMED" : "AUTO_ALLOWED";
    // `allow_policy` has already passed PDP eligibility above; for non-auto decision rows the
    // shared execution path requires enabled config/budget but skips only the raw auto_allowed flag.

    // 5. Sliding-window budget, counting only committed successful (`executed`) invocations.
    // W2-B K4: this check-and-claim is a synchronous critical section — no await sits between the
    // read, the comparison and the seat claim. The ledger's active reservations cover concurrent
    // attempts whose `executed` row has not been written yet. The slow handler runs outside any
    // lock, so it no longer blocks a different capability or an already-approved ticket.
    let budgetReservationId: string | null = null;
    if (decision.budget !== null) {
      const windowStart = new Date(start.ms - decision.budget.windowSeconds * 1000).toISOString();
      let used: number;
      try {
        used = this.invocationsStore.countExecutedInWindow(capabilityId, windowStart, start.iso);
      } catch {
        return errResult("CAPABILITY_AUDIT_FAILED", COMPANION_CAPABILITY_GATEWAY_MESSAGES.CAPABILITY_AUDIT_FAILED);
      }
      const poolId = `capability:${capabilityId}:${String(decision.budget.windowSeconds)}`;
      let claim = this.budgetReservations.tryReserve({
        poolId,
        capacity: decision.budget.maxCallsPerWindow,
        units: 1,
        used,
        nowMs: start.ms,
      });
      if (!claim.ok && claim.code === "BUDGET_EXHAUSTED" && claim.activeUnits > 0) {
        // A concurrent admission of the same budget holds the last seat. Wait for its settlement
        // and re-read the committed count before declaring budget_exceeded: the familiar sequential
        // outcome (executed → budget_exceeded) is preserved without blocking other capabilities.
        // Bound the wait: an unrelated capability is never held by this path, and a stuck
        // handler can delay only its own budget's loser by at most this short threshold.
        await this.budgetReservations.waitForChange(poolId, 1_000);
        try {
          used = this.invocationsStore.countExecutedInWindow(capabilityId, windowStart, start.iso);
        } catch {
          return errResult("CAPABILITY_AUDIT_FAILED", COMPANION_CAPABILITY_GATEWAY_MESSAGES.CAPABILITY_AUDIT_FAILED);
        }
        claim = this.budgetReservations.tryReserve({
          poolId,
          capacity: decision.budget.maxCallsPerWindow,
          units: 1,
          used,
          nowMs: start.ms,
        });
      }
      if (!claim.ok) {
        const audit = this.singleDecision({
          capabilityId,
          configVersion: decision.configVersion,
          outcome: "budget_exceeded",
          reasonCode: "BUDGET_EXCEEDED",
          at: start.iso,
        });
        if (!audit) return auditFailed();
        return errResult("CAPABILITY_BUDGET_EXCEEDED", COMPANION_CAPABILITY_GATEWAY_MESSAGES.CAPABILITY_BUDGET_EXCEEDED, {
          reasonCode: "BUDGET_EXCEEDED",
          auditId: audit.id,
        });
      }
      budgetReservationId = claim.reservationId;
    }

    try {
    // 5b. Owner-grant channel: redeem atomically after every ordinary gate has passed and before
    // any `started` audit or handler call. A successful redeem is final (no rollback on later
    // failure): consumed happens before the handler and the grant can never be used a second time.
    if (mode === "owner_grant") {
      if (!this.grantsStore) {
        return errResult("CAPABILITY_UNSUPPORTED", COMPANION_CAPABILITY_GATEWAY_MESSAGES.CAPABILITY_UNSUPPORTED);
      }
      let redeemResult: ReturnType<CompanionCapabilityGrantStore["redeem"]>;
      try {
        redeemResult = this.grantsStore.redeem(rawOptions.grantId as string, {
          capabilityId,
          scope: rawOptions.scope as string,
          ...(rawOptions.callId !== undefined ? { callId: rawOptions.callId as string | null } : {}),
          ...(rawOptions.agentId !== undefined ? { agentId: rawOptions.agentId as string | null } : {}),
          ...(rawOptions.sessionId !== undefined ? { sessionId: rawOptions.sessionId as string | null } : {}),
          ...(rawOptions.ownerId !== undefined ? { ownerId: rawOptions.ownerId as string } : {}),
          now: start.iso,
        });
      } catch {
        return errResult("CAPABILITY_AUDIT_FAILED", COMPANION_CAPABILITY_GATEWAY_MESSAGES.CAPABILITY_AUDIT_FAILED);
      }
      if (!redeemResult.ok) {
        const mapped = OWNER_GRANT_DENIAL_REASONS[redeemResult.code];
        if (mapped) {
          const audit = this.singleDecision({
            capabilityId,
            configVersion: decision.configVersion,
            outcome: "denied",
            reasonCode: mapped,
            at: start.iso,
          });
          if (!audit) return auditFailed();
          return errResult(redeemResult.code, redeemResult.message, { reasonCode: mapped, auditId: audit.id });
        }
        if (redeemResult.code === "GRANT_INVALID") return invalid();
        return errResult("CAPABILITY_AUDIT_FAILED", COMPANION_CAPABILITY_GATEWAY_MESSAGES.CAPABILITY_AUDIT_FAILED);
      }
    }

    // 6. Append `started` BEFORE invoking the handler. If this fails, zero handler calls.
    const started = this.appendAudit({
      capabilityId,
      configVersion: decision.configVersion,
      outcome: "started",
      reasonCode: executionReason,
      startedAt: start.iso,
      argsDigest: auditArgsDigest,
      resultDigest: null,
      resultBytes: null,
    });
    if (!started) return auditFailed();

    const monoStart = this.monotonicNowMs();
    let rawOutput: unknown;
    let handlerThrew = false;
    try {
      rawOutput = mode === "ticket_authorized" ? await handler(ticketArgs) : await handler();
    } catch {
      handlerThrew = true;
    }
    const durationMs = this.measuredDuration(monoStart);
    const endedAt = this.endTimestamp(start.iso, start.ms);

    if (handlerThrew) {
      const errorAudit = this.terminalErrorAudit({
        attemptId: started.attemptId,
        capabilityId,
        configVersion: decision.configVersion,
        reasonCode: "HANDLER_ERROR",
        startedAt: started.startedAt,
        endedAt,
        durationMs,
      });
      if (!errorAudit) return auditFailed();
      return errResult("CAPABILITY_EXECUTION_FAILED", COMPANION_CAPABILITY_GATEWAY_MESSAGES.CAPABILITY_EXECUTION_FAILED, {
        reasonCode: "HANDLER_ERROR",
        auditId: errorAudit.id,
      });
    }

    const validated = validateCompanionCapabilityOutput(rawOutput);
    if (!validated.ok) {
      const errorAudit = this.terminalErrorAudit({
        attemptId: started.attemptId,
        capabilityId,
        configVersion: decision.configVersion,
        reasonCode: validated.reasonCode,
        startedAt: started.startedAt,
        endedAt,
        durationMs,
      });
      if (!errorAudit) return auditFailed();
      return errResult("CAPABILITY_OUTPUT_REJECTED", COMPANION_CAPABILITY_GATEWAY_MESSAGES.CAPABILITY_OUTPUT_REJECTED, {
        reasonCode: validated.reasonCode,
        auditId: errorAudit.id,
      });
    }

    // 7. Append `executed` with digest + byte count only. A failed write must not return output.
    const executed = this.appendAudit({
      attemptId: started.attemptId,
      capabilityId,
      configVersion: decision.configVersion,
      outcome: "executed",
      reasonCode: executionReason,
      startedAt: started.startedAt,
      endedAt,
      durationMs,
      argsDigest: auditArgsDigest,
      resultDigest: validated.digest,
      resultBytes: validated.bytes,
    });
    if (!executed) {
      return errResult("CAPABILITY_AUDIT_FAILED", COMPANION_CAPABILITY_GATEWAY_MESSAGES.CAPABILITY_AUDIT_FAILED, {
        outcome: "error",
        reasonCode: "AUDIT_WRITE_FAILED",
        startedAuditId: started.id,
      });
    }
    if (budgetReservationId !== null) {
      this.budgetReservations.commit(budgetReservationId);
      budgetReservationId = null;
    }
    return okResult({
      outcome: "executed",
      output: validated.output,
      auditId: executed.id,
      durationMs: executed.durationMs ?? durationMs,
      executedVia: mode === "owner_grant" || mode === "ticket_authorized"
        ? "owner_grant" : mode === "owner_confirmed" ? "owner_confirmed" : "auto_allowed",
    });
    } finally {
      if (budgetReservationId !== null) {
        try { this.budgetReservations.release(budgetReservationId); } catch { /* in-memory ledger */ }
      }
    }
  }
}

/** Exposed for type-level tests: outcome values accepted by audit inputs. */
export type CompanionCapabilityAuditedOutcome = CompanionCapabilityInvocationOutcome;
