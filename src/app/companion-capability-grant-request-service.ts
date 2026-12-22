/**
 * Companion capability owner-grant request service (Phase II P3 owner-approval flow).
 *
 * Host-internal only. There is NO HTTP submit route and NO model-tool parameters path: trusted
 * host code (a future tools/pre-execute adapter, or a test) calls `submit()` to record one
 * pending request. The owner-facing routes call `listPending()` / `decideAsOwner()` /
 * `cancelAsOwner()`; the host tool surface has the single redemption entrypoint
 * `redeemForToolCall()`.
 *
 * The request is not a permission. The ONLY code path that calls `grantStore.issue()` is
 * `decideAsOwner(requestId, "allow")` in the same immediate transaction that moves
 * pending -> allowed. The plaintext grantId lives only in the in-memory vault (never in DB, DTO or
 * log). `redeemForToolCall()` hands that token to the existing Gateway
 * `executeWithOwnerGrant()` and marks the request consumed after the grant ledger shows it.
 */
import {
  COMPANION_CAPABILITY_GRANT_REQUEST_LIMITS as LIMITS,
  COMPANION_CAPABILITY_GRANT_REQUEST_MESSAGES as MESSAGES,
  toCompanionCapabilityGrantRequestView,
  type CompanionCapabilityGrantRequestRecord,
  type CompanionCapabilityGrantRequestView,
} from "../domain/companion-capability-grant-request.ts";
import { errResult, okResult, type DomainResult } from "../domain/types.ts";
import type { CompanionCapabilityGateway, CompanionCapabilityGatewayExecuted } from "./companion-capability-gateway.ts";
import type { CompanionCapabilityRegistryStore } from "../storage/companion-capability-registry-store.ts";
import type { CompanionCapabilityGrantStore } from "../storage/companion-capability-grant-store.ts";
import type {
  CompanionCapabilityGrantRequestReconcileCounts,
  CompanionCapabilityGrantRequestStore,
} from "../storage/companion-capability-grant-request-store.ts";

const REQUEST_ID_RE = /^crq_[A-Za-z0-9_-]{1,124}$/;
const CAPABILITY_ID_RE = /^cp_[A-Za-z0-9_-]{1,125}$/;
const SCOPE_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,127}$/;
const UNSAFE_CONTROL_RE = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/u;
const SUBMIT_KEYS = new Set(["capabilityId", "scope", "callId", "agentId", "sessionId", "ttlMs"]);
const BINDING_KEYS = new Set(["capabilityId", "scope", "callId", "agentId", "sessionId"]);
const LIST_KEYS = new Set(["state", "limit", "offset"]);

export interface CompanionCapabilityGrantRequestServiceOptions {
  readonly requestStore: CompanionCapabilityGrantRequestStore;
  readonly grantStore: CompanionCapabilityGrantStore;
  readonly registryStore: CompanionCapabilityRegistryStore;
  readonly gateway: CompanionCapabilityGateway;
  readonly now?: () => string;
}

export interface CompanionCapabilityGrantRequestSubmitInput {
  readonly capabilityId: string;
  readonly scope: string;
  readonly callId: string;
  readonly agentId: string;
  readonly sessionId: string;
  readonly ttlMs?: number;
}

export interface CompanionCapabilityGrantRequestBinding {
  readonly capabilityId: string;
  readonly scope: string;
  readonly callId: string;
  readonly agentId: string;
  readonly sessionId: string;
}

export interface CompanionCapabilityGrantRequestListResult {
  readonly pendingCount: number;
  readonly items: readonly CompanionCapabilityGrantRequestView[];
}

export interface CompanionCapabilityGrantRequestExpireResult {
  readonly expiredPending: number;
  readonly expiredAllowed: number;
}

interface VaultEntry {
  readonly grantId: string;
  readonly expiresAtMs: number;
}

class GrantRequestAbort extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.name = "GrantRequestAbort";
    this.code = code;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function fail<T = never>(code: string): DomainResult<T> {
  return errResult<T>(code, MESSAGES[code] ?? MESSAGES.GRANT_REQUEST_STORAGE_FAILED!);
}

function parseBindingValue(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= LIMITS.bindingMaxChars
    && value === value.trim() && value.isWellFormed() && !UNSAFE_CONTROL_RE.test(value)
    && !/\s/u.test(value);
}

type ParsedBinding = CompanionCapabilityGrantRequestBinding;

/** Strict exact-five-field binding parse; null means malformed -> caller maps to BINDING_MISMATCH. */
function parseBindingObject(binding: unknown): ParsedBinding | null {
  if (!isPlainRecord(binding)) return null;
  const keys = Object.keys(binding);
  if (keys.length !== BINDING_KEYS.size) return null;
  for (const key of keys) if (!BINDING_KEYS.has(key)) return null;
  const { capabilityId, scope, callId, agentId, sessionId } = binding;
  if (typeof capabilityId !== "string" || !CAPABILITY_ID_RE.test(capabilityId)) return null;
  if (typeof scope !== "string" || !SCOPE_TOKEN_RE.test(scope)) return null;
  if (!parseBindingValue(callId) || !parseBindingValue(agentId) || !parseBindingValue(sessionId)) return null;
  return { capabilityId, scope, callId, agentId, sessionId };
}

function bindingMatches(record: CompanionCapabilityGrantRequestRecord, binding: ParsedBinding): boolean {
  return record.capabilityId === binding.capabilityId
    && record.scope === binding.scope
    && record.callId === binding.callId
    && record.agentId === binding.agentId
    && record.sessionId === binding.sessionId;
}

/**
 * The same 7-condition safe read-only manifest gate as the Gateway's private
 * safeManifestForReadOnly(): enabled + productionReady + host_gateway + read + idempotent +
 * none_read + auto_allowed_candidate.
 */
function isSafeReadOnlyManifest(manifest: {
  readonly enabled: boolean;
  readonly productionReady: boolean;
  readonly toolProvider: string;
  readonly riskClass: string;
  readonly idempotent: boolean;
  readonly effectKind: string;
  readonly riskFloor: string;
}): boolean {
  return manifest.enabled === true
    && manifest.productionReady === true
    && manifest.toolProvider === "host_gateway"
    && manifest.riskClass === "read"
    && manifest.idempotent === true
    && manifest.effectKind === "none_read"
    && manifest.riskFloor === "auto_allowed_candidate";
}

export class CompanionCapabilityGrantRequestService {
  private readonly requestStore: CompanionCapabilityGrantRequestStore;
  private readonly grantStore: CompanionCapabilityGrantStore;
  private readonly registryStore: CompanionCapabilityRegistryStore;
  private readonly gateway: CompanionCapabilityGateway;
  private readonly clock: () => string;
  /** The only place a plaintext grantId ever lives: requestId -> {grantId, expiresAtMs}. */
  private readonly vault = new Map<string, VaultEntry>();

  constructor(options: CompanionCapabilityGrantRequestServiceOptions) {
    if (!isPlainRecord(options)) throw new TypeError("CompanionCapabilityGrantRequestService options are required");
    if (options.now !== undefined && typeof options.now !== "function") throw new TypeError("now must be a function");
    this.requestStore = options.requestStore;
    this.grantStore = options.grantStore;
    this.registryStore = options.registryStore;
    this.gateway = options.gateway;
    this.clock = options.now ?? (() => new Date().toISOString());
  }

  private nowValue(explicit?: string): { readonly iso: string; readonly ms: number } | null {
    const raw = explicit === undefined ? this.clock() : explicit;
    if (typeof raw !== "string") return null;
    const ms = Date.parse(raw);
    if (!Number.isFinite(ms)) return null;
    return { iso: new Date(ms).toISOString(), ms };
  }

  private purgeVault(nowMs: number): void {
    for (const [requestId, entry] of this.vault) {
      if (entry.expiresAtMs <= nowMs) this.vault.delete(requestId);
    }
  }

  /** Debug-only count (never exposes ids). */
  vaultSize(): number {
    return this.vault.size;
  }

  /**
   * Requester surface (host-trusted adapter / test): record one pending request.
   * Never issues a grant, never calls the gateway or a handler, never writes an invocation audit.
   */
  submit(input: CompanionCapabilityGrantRequestSubmitInput): DomainResult<CompanionCapabilityGrantRequestView> {
    let v: Record<string, unknown>;
    let capabilityId: string;
    let scope: string;
    let callId: string;
    let agentId: string;
    let sessionId: string;
    let ttlMs: number;
    let now: { readonly iso: string; readonly ms: number };
    try {
      if (!isPlainRecord(input)) return fail("GRANT_REQUEST_INVALID");
      for (const key of Object.keys(input)) {
        if (!SUBMIT_KEYS.has(key)) return fail("GRANT_REQUEST_INVALID");
      }
      v = input as unknown as Record<string, unknown>;
      if (typeof v.capabilityId !== "string" || !CAPABILITY_ID_RE.test(v.capabilityId)) {
        return fail("GRANT_REQUEST_INVALID");
      }
      capabilityId = v.capabilityId;
      if (typeof v.scope !== "string" || !SCOPE_TOKEN_RE.test(v.scope)) return fail("GRANT_REQUEST_INVALID");
      scope = v.scope;
      if (!parseBindingValue(v.callId) || !parseBindingValue(v.agentId) || !parseBindingValue(v.sessionId)) {
        return fail("GRANT_REQUEST_INVALID");
      }
      callId = v.callId;
      agentId = v.agentId;
      sessionId = v.sessionId;
      if (v.ttlMs === undefined) {
        ttlMs = LIMITS.ttlMsDefault;
      } else if (typeof v.ttlMs !== "number" || !Number.isSafeInteger(v.ttlMs)
        || v.ttlMs < 1 || v.ttlMs > LIMITS.ttlMsMax) {
        return fail("GRANT_REQUEST_INVALID");
      } else {
        ttlMs = v.ttlMs;
      }
      const parsedNow = this.nowValue();
      if (!parsedNow) return fail("GRANT_REQUEST_INVALID");
      now = parsedNow;
    } catch {
      return fail("GRANT_REQUEST_INVALID");
    }

    try {
      const manifest = this.registryStore.getCapability(capabilityId);
      if (!manifest) return fail("GRANT_REQUEST_NOT_FOUND");
      const decision = this.registryStore.resolveCapabilityPolicy(capabilityId, { scope, now: now.iso });
      if (decision.outcome === "deny") return fail("GRANT_REQUEST_POLICY_DENIED");
      if (decision.outcome === "auto_allowed") return fail("GRANT_REQUEST_NOT_REQUIRED");
      if (decision.outcome !== "owner_confirm") return fail("GRANT_REQUEST_UNSUPPORTED");
      if (!isSafeReadOnlyManifest(manifest)) return fail("GRANT_REQUEST_UNSUPPORTED");

      // Read-time expiry sweep first so a stale pending row does not hold quota or poison duplicate handling.
      this.requestStore.expireDue(now.iso);
      this.purgeVault(now.ms);

      const existing = this.requestStore.findByCallKey(sessionId, callId);
      if (existing) {
        const same = existing.capabilityId === capabilityId && existing.scope === scope
          && existing.callId === callId && existing.agentId === agentId && existing.sessionId === sessionId;
        if (!same) return fail("GRANT_REQUEST_CONFLICT");
        return okResult(toCompanionCapabilityGrantRequestView(existing));
      }
      if (this.requestStore.countPending() >= LIMITS.pendingMaxPerOwner) return fail("GRANT_REQUEST_LIMIT_EXCEEDED");
      if (this.requestStore.countPendingBySession(sessionId) >= LIMITS.pendingMaxPerSession) {
        return fail("GRANT_REQUEST_LIMIT_EXCEEDED");
      }

      const expiresAt = new Date(now.ms + ttlMs).toISOString();
      const inserted = this.requestStore.insertPending({
        capabilityId, scope, callId, agentId, sessionId,
        requestedAt: now.iso, expiresAt,
      });
      if (!inserted.ok) {
        if (inserted.code === "GRANT_REQUEST_CONFLICT") return fail("GRANT_REQUEST_CONFLICT");
        if (inserted.code === "GRANT_REQUEST_INVALID") return fail("GRANT_REQUEST_INVALID");
        return fail("GRANT_REQUEST_STORAGE_FAILED");
      }
      return okResult(toCompanionCapabilityGrantRequestView(inserted.data));
    } catch {
      return fail("GRANT_REQUEST_STORAGE_FAILED");
    }
  }

  /** Requester surface: turn-aborted cancellation. Only a pending request with the exact binding. */
  cancel(requestId: string, binding: CompanionCapabilityGrantRequestBinding): DomainResult<CompanionCapabilityGrantRequestView> {
    if (typeof requestId !== "string" || !REQUEST_ID_RE.test(requestId)) return fail("GRANT_REQUEST_NOT_FOUND");
    const parsedBinding = parseBindingObject(binding);
    if (!parsedBinding) return fail("GRANT_REQUEST_BINDING_MISMATCH");
    const now = this.nowValue();
    if (!now) return fail("GRANT_REQUEST_INVALID");
    try {
      return this.requestStore.runInImmediateTx(() => {
        this.requestStore.expireDue(now.iso);
        const record = this.requestStore.get(requestId);
        if (!record) return fail("GRANT_REQUEST_NOT_FOUND");
        if (record.state === "expired") return fail("GRANT_REQUEST_EXPIRED");
        if (record.state !== "pending") return fail("GRANT_REQUEST_NOT_PENDING");
        if (!bindingMatches(record, parsedBinding)) return fail("GRANT_REQUEST_BINDING_MISMATCH");
        if (!this.requestStore.markCancelled(requestId, now.iso)) return fail("GRANT_REQUEST_NOT_PENDING");
        const updated = this.requestStore.get(requestId);
        return updated ? okResult(toCompanionCapabilityGrantRequestView(updated)) : fail("GRANT_REQUEST_STORAGE_FAILED");
      });
    } catch {
      return fail("GRANT_REQUEST_STORAGE_FAILED");
    }
  }

  /** Requester surface read. Returns null for unknown/malformed/other-owner ids (no oracle). */
  get(requestId: string): CompanionCapabilityGrantRequestView | null {
    if (typeof requestId !== "string" || !REQUEST_ID_RE.test(requestId)) return null;
    const record = this.requestStore.get(requestId);
    return record ? toCompanionCapabilityGrantRequestView(record) : null;
  }

  /** Owner surface: list one state page (default pending) after the expiry sweep. */
  listPending(options: { readonly limit?: number; readonly offset?: number; readonly state?: string } = {})
    : DomainResult<CompanionCapabilityGrantRequestListResult> {
    try {
      if (!isPlainRecord(options)) return fail("GRANT_REQUEST_INVALID");
      for (const key of Object.keys(options)) if (!LIST_KEYS.has(key)) return fail("GRANT_REQUEST_INVALID");
      const limit = options.limit === undefined ? LIMITS.listDefaultLimit : options.limit;
      const offset = options.offset === undefined ? 0 : options.offset;
      if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > LIMITS.listMaxLimit) {
        return fail("GRANT_REQUEST_INVALID");
      }
      if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) return fail("GRANT_REQUEST_INVALID");
      const state = options.state === undefined ? "pending" : options.state;
      if (typeof state !== "string"
        || !["pending", "allowed", "denied", "cancelled", "expired", "consumed"].includes(state)) {
        return fail("GRANT_REQUEST_INVALID");
      }
      const now = this.nowValue();
      if (!now) return fail("GRANT_REQUEST_INVALID");
      this.requestStore.expireDue(now.iso);
      this.purgeVault(now.ms);
      const listed = this.requestStore.list({ state: state as never, limit, offset });
      if (!listed.ok) return fail("GRANT_REQUEST_INVALID");
      const data = Object.freeze({
        pendingCount: this.requestStore.countPending(),
        items: Object.freeze(listed.data.map(toCompanionCapabilityGrantRequestView)),
      });
      // DomainResult envelope plus direct fields for callers that read the design's bare shape.
      return Object.freeze({ ...okResult(data), ...data }) as DomainResult<CompanionCapabilityGrantRequestListResult>;
    } catch {
      return fail("GRANT_REQUEST_STORAGE_FAILED");
    }
  }

  private stillOwnerConfirm(record: CompanionCapabilityGrantRequestRecord, nowIso: string): boolean {
    try {
      const manifest = this.registryStore.getCapability(record.capabilityId);
      if (!manifest || !isSafeReadOnlyManifest(manifest)) return false;
      const decision = this.registryStore.resolveCapabilityPolicy(record.capabilityId, {
        scope: record.scope,
        now: nowIso,
      });
      return decision.outcome === "owner_confirm";
    } catch {
      return false;
    }
  }

  /**
   * Owner surface: the ONLY code path that calls grantStore.issue(). `allow` runs in one immediate
   * transaction: pending -> allowed + issue(exact row bindings) + grant_ref/grant_expires_at.
   * The plaintext grantId goes to the in-memory vault only after commit and never into the view.
   */
  decideAsOwner(requestId: string, decision: "allow" | "deny"): DomainResult<CompanionCapabilityGrantRequestView> {
    if (decision !== "allow" && decision !== "deny") return fail("GRANT_REQUEST_INVALID");
    if (typeof requestId !== "string" || !REQUEST_ID_RE.test(requestId)) return fail("GRANT_REQUEST_NOT_FOUND");
    const now = this.nowValue();
    if (!now) return fail("GRANT_REQUEST_INVALID");
    let pendingVault: VaultEntry | null = null;
    try {
      const result = this.requestStore.runInImmediateTx((): DomainResult<CompanionCapabilityGrantRequestView> => {
        this.requestStore.expireDue(now.iso);
        const record = this.requestStore.get(requestId);
        if (!record) return fail("GRANT_REQUEST_NOT_FOUND");
        if (record.state === "expired") return fail("GRANT_REQUEST_EXPIRED");
        if (record.state !== "pending") return fail("GRANT_REQUEST_NOT_PENDING");
        if (decision === "deny") {
          if (!this.requestStore.markDenied(requestId, now.iso)) return fail("GRANT_REQUEST_NOT_PENDING");
          const updated = this.requestStore.get(requestId);
          return updated ? okResult(toCompanionCapabilityGrantRequestView(updated)) : fail("GRANT_REQUEST_STORAGE_FAILED");
        }
        // allow: re-check the live policy/manifest (deny if the owner config changed).
        if (!this.stillOwnerConfirm(record, now.iso)) {
          this.requestStore.markRequestExpired(requestId);
          return fail("GRANT_REQUEST_POLICY_CHANGED");
        }
        const remainingMs = Date.parse(record.expiresAt) - now.ms;
        if (remainingMs <= 0) {
          this.requestStore.markRequestExpired(requestId);
          return fail("GRANT_REQUEST_EXPIRED");
        }
        const ttlMs = Math.min(30_000, remainingMs);
        const issued = this.grantStore.issue({
          capabilityId: record.capabilityId,
          scope: record.scope,
          callId: record.callId,
          agentId: record.agentId,
          sessionId: record.sessionId,
          ttlMs,
          now: now.iso,
        });
        if (!issued.ok) throw new GrantRequestAbort("GRANT_REQUEST_GRANT_FAILED");
        if (!this.requestStore.markAllowed(requestId, now.iso, issued.data.id, issued.data.expiresAt)) {
          throw new GrantRequestAbort("GRANT_REQUEST_NOT_PENDING");
        }
        pendingVault = { grantId: issued.data.grantId, expiresAtMs: Date.parse(issued.data.expiresAt) };
        const updated = this.requestStore.get(requestId);
        return updated ? okResult(toCompanionCapabilityGrantRequestView(updated)) : fail("GRANT_REQUEST_STORAGE_FAILED");
      });
      if (result.ok && pendingVault) this.vault.set(requestId, pendingVault);
      return result;
    } catch (error) {
      if (error instanceof GrantRequestAbort) return fail(error.code);
      return fail("GRANT_REQUEST_STORAGE_FAILED");
    }
  }

  /** Owner surface: pending -> cancelled (OWNER_CANCELLED); no grant. */
  cancelAsOwner(requestId: string): DomainResult<CompanionCapabilityGrantRequestView> {
    if (typeof requestId !== "string" || !REQUEST_ID_RE.test(requestId)) return fail("GRANT_REQUEST_NOT_FOUND");
    const now = this.nowValue();
    if (!now) return fail("GRANT_REQUEST_INVALID");
    try {
      return this.requestStore.runInImmediateTx(() => {
        this.requestStore.expireDue(now.iso);
        const record = this.requestStore.get(requestId);
        if (!record) return fail("GRANT_REQUEST_NOT_FOUND");
        if (record.state === "expired") return fail("GRANT_REQUEST_EXPIRED");
        if (record.state !== "pending") return fail("GRANT_REQUEST_NOT_PENDING");
        if (!this.requestStore.markCancelled(requestId, now.iso)) return fail("GRANT_REQUEST_NOT_PENDING");
        const updated = this.requestStore.get(requestId);
        return updated ? okResult(toCompanionCapabilityGrantRequestView(updated)) : fail("GRANT_REQUEST_STORAGE_FAILED");
      });
    } catch {
      return fail("GRANT_REQUEST_STORAGE_FAILED");
    }
  }

  /** Owner surface / sweep: pending expiry plus allowed grant expiry; also purges the vault. */
  expireDue(now?: string): CompanionCapabilityGrantRequestExpireResult {
    const parsed = this.nowValue(now);
    if (!parsed) return { expiredPending: 0, expiredAllowed: 0 };
    const counts = this.requestStore.expireDue(parsed.iso);
    this.purgeVault(parsed.ms);
    return counts;
  }

  /**
   * Host tool surface — the only redemption entrypoint. Takes the plaintext grantId from the
   * in-memory vault, calls gateway.executeWithOwnerGrant (exact row bindings, never caller
   * capability/scope), then records consumed when the grant ledger shows it.
   */
  async redeemForToolCall(
    requestId: string,
    binding: CompanionCapabilityGrantRequestBinding,
  ): Promise<DomainResult<CompanionCapabilityGatewayExecuted>> {
    if (typeof requestId !== "string" || !REQUEST_ID_RE.test(requestId)) return fail("GRANT_REQUEST_NOT_FOUND");
    const parsedBinding = parseBindingObject(binding);
    if (!parsedBinding) return fail("GRANT_REQUEST_BINDING_MISMATCH");
    const now = this.nowValue();
    if (!now) return fail("GRANT_REQUEST_INVALID");
    try {
      this.requestStore.expireDue(now.iso);
      this.purgeVault(now.ms);
      const record = this.requestStore.get(requestId);
      if (!record) return fail("GRANT_REQUEST_NOT_FOUND");
      if (record.state === "expired") return fail("GRANT_REQUEST_EXPIRED");
      if (record.state !== "allowed") return fail("GRANT_REQUEST_NOT_PENDING");
      if (record.grantExpiresAt === null || now.ms >= Date.parse(record.grantExpiresAt)) {
        this.requestStore.markGrantExpiredUnused(requestId);
        this.vault.delete(requestId);
        return fail("GRANT_REQUEST_EXPIRED");
      }
      if (!bindingMatches(record, parsedBinding)) return fail("GRANT_REQUEST_BINDING_MISMATCH");
      const entry = this.vault.get(requestId);
      if (!entry || entry.expiresAtMs <= now.ms) return fail("GRANT_REQUEST_TOKEN_UNAVAILABLE");

      const result = await this.gateway.executeWithOwnerGrant(record.capabilityId, {
        scope: record.scope,
        grantId: entry.grantId,
        callId: record.callId,
        agentId: record.agentId,
        sessionId: record.sessionId,
        now: now.iso,
      });

      let grant: ReturnType<CompanionCapabilityGrantStore["peek"]> = null;
      try {
        grant = record.grantRef === null ? null : this.grantStore.peek(record.grantRef);
      } catch {
        grant = null;
      }
      if (grant && grant.outcome === "consumed") {
        const auditId = result.ok
          ? result.data.auditId
          : (typeof result.detail?.auditId === "string"
            ? result.detail.auditId
            : (typeof result.detail?.startedAuditId === "string" ? result.detail.startedAuditId : null));
        try {
          this.requestStore.markConsumed(requestId, grant.consumedAt ?? now.iso, auditId);
        } catch {
          /* best effort: a later reconcile() reads grant.outcome and repairs this linkage */
        }
        this.vault.delete(requestId);
      }
      return result;
    } catch {
      return fail("GRANT_REQUEST_STORAGE_FAILED");
    }
  }

  /**
   * §6 reconciliation: applies the read-time semantics (repair allowed requests whose grant is
   * already consumed by reading grant.outcome only, never re-issuing) and returns violation
   * counts. Healthy state returns every count 0.
   */
  reconcile(now?: string): CompanionCapabilityGrantRequestReconcileCounts {
    const parsed = this.nowValue(now);
    if (!parsed) throw new Error("reconcile now is invalid");
    this.requestStore.expireDue(parsed.iso);
    this.purgeVault(parsed.ms);
    try {
      let page = this.requestStore.list({ state: "allowed", limit: LIMITS.listMaxLimit, offset: 0 });
      if (page.ok) {
        for (const record of page.data) {
          if (record.grantRef === null) continue;
          const grant = this.grantStore.peek(record.grantRef);
          if (grant && grant.outcome === "consumed" && grant.consumedAt) {
            this.requestStore.markConsumed(record.requestId, grant.consumedAt, record.lastAuditId);
            this.vault.delete(record.requestId);
          }
        }
      }
    } catch {
      /* report below reflects the unresolvable leftovers */
    }
    return this.requestStore.reconcileCounts(parsed.iso);
  }
}
