/**
 * Companion capability owner-grant request service (3.0 P0-02 / P0-05 / P0-06 hardened).
 *
 * Host-internal only. There is NO HTTP submit route: trusted host code calls `submit()` to record
 * one `pending` request. When the new approval-ticket table (`sf_capability_approval_tickets`) is
 * present (or an `approvalTicketStore` is injected), ALL new requests and state transitions land in
 * that table and `0043` (`sf_companion_capability_grant_requests`) is never inserted or updated.
 *
 * Human owner decisions are accepted ONLY through HTTP boundary methods that:
 *   1. call `rctx.requireOwner()` and read the module-private WeakMap record via
 *      `readVerifiedOwnerContext(rctx)` (never `body.actor` or caller-supplied identity strings);
 *   2. issue and verify an HMAC-SHA256 `OwnerDecisionProof` (private key in module memory, object
 *      identity in a private WeakSet, single-use `jti`, 60s expiry) bound to requestId + actionDigest;
 *   3. pass `assertHumanGate` with all four attribution slots and `recordedBy` not starting `tool:`.
 * The legacy two-argument owner decision method is removed.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { sha256Hex } from "../domain/hashing.ts";
import { canonicalJson } from "../domain/events-hashchain.ts";
import { NON_HUMAN_ACTOR_ID_RE, assertHumanGate, type HumanGateAuditSink } from "../domain/governance-kernel.ts";
import {
  COMPANION_CAPABILITY_GRANT_REQUEST_LIMITS as LIMITS,
  COMPANION_CAPABILITY_GRANT_REQUEST_MESSAGES as MESSAGES,
  toCompanionCapabilityGrantRequestView,
  type CompanionCapabilityGrantRequestRecord,
  type CompanionCapabilityGrantRequestView,
} from "../domain/companion-capability-grant-request.ts";
import { errResult, okResult, type DomainResult } from "../domain/types.ts";
import { inImmediateTx, type SqlDatabase } from "../storage/sqlite-engine.ts";
import { storeDatabaseOf } from "../storage/store-database.ts";
import {
  ApprovalTicketError,
  ApprovalTicketStore,
  DEFAULT_APPROVAL_WAIT_TTL_MS,
  MAX_APPROVAL_WAIT_TTL_MS,
  parseTicketArgsEnvelope,
  recomputeTicketActionDigest,
  type ApprovalTicketRecord,
} from "../storage/approval-ticket-store.ts";
import { isVerifiedOwnerHttpContext, readVerifiedOwnerContext, type RouteContext } from "../host/route-helpers.ts";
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
const SUBMIT_KEYS = new Set(["capabilityId", "scope", "callId", "agentId", "sessionId", "ttlMs", "args"]);
const BINDING_KEYS = new Set(["capabilityId", "scope", "callId", "agentId", "sessionId"]);
const LIST_KEYS = new Set(["state", "limit", "offset"]);

const PROOF_TTL_MS = 60_000;
const OWNER_PROOF_RECORDED_BY = "panel:companion_tool_capabilities_owner";

/** Module-private proof signing secret: never exported, persisted or logged. */
const PROOF_SECRET = randomBytes(32);
/** Module-private set of proof object references actually issued by this module instance. */
const ISSUED_PROOFS = new WeakSet<object>();
/** Consumed `jti` -> expiry epoch ms (purged lazily so replay protection outlives proof exp). */
const CONSUMED_PROOF_JTIS = new Map<string, number>();

export interface OwnerDecisionProof {
  readonly requestId: string;
  readonly actionDigest: string;
  readonly principalId: string;
  readonly exp: number;
  readonly jti: string;
  readonly attestation: string;
}

function throwGateError(code: string): never {
  const err = new Error(code) as Error & { code: string };
  err.code = code;
  throw err;
}

function computeProofAttestation(fields: Omit<OwnerDecisionProof, "attestation">): string {
  return createHmac("sha256", PROOF_SECRET).update(canonicalJson({
    requestId: fields.requestId,
    actionDigest: fields.actionDigest,
    principalId: fields.principalId,
    exp: fields.exp,
    jti: fields.jti,
  }), "utf8").digest("hex");
}

function pruneConsumedJtis(nowMs: number): void {
  for (const [jti, expiry] of CONSUMED_PROOF_JTIS) {
    if (expiry <= nowMs) CONSUMED_PROOF_JTIS.delete(jti);
  }
}

/** Private proof issuer — callable only inside this module after `readVerifiedOwnerContext` hits. */
function issueOwnerDecisionProof(rctx: unknown, requestId: string, actionDigest: string): OwnerDecisionProof {
  const verified = readVerifiedOwnerContext(rctx);
  if (!verified || typeof verified.principalId !== "string" || verified.principalId.trim().length === 0
    || NON_HUMAN_ACTOR_ID_RE.test(verified.principalId)) {
    throwGateError("FORGED_OWNER_PEER");
  }
  const principalId = verified.principalId;
  const exp = Date.now() + PROOF_TTL_MS;
  const jti = randomBytes(16).toString("base64url");
  const body: Omit<OwnerDecisionProof, "attestation"> = { requestId, actionDigest, principalId, exp, jti };
  const proof = Object.freeze(Object.seal({ ...body, attestation: computeProofAttestation(body) }));
  ISSUED_PROOFS.add(proof);
  return proof;
}

/** Private proof verifier — WeakSet brand + HMAC constant-time compare + exp + one-shot jti. */
function verifyOwnerProof(
  proof: unknown,
  expectedRequestId: string,
  expectedActionDigest: string,
): { readonly principalId: string } {
  const nowMs = Date.now();
  pruneConsumedJtis(nowMs);
  if (typeof proof !== "object" || proof === null || !ISSUED_PROOFS.has(proof)) {
    throwGateError("FORGED_OWNER_PEER");
  }
  const p = proof as OwnerDecisionProof;
  if (p.requestId !== expectedRequestId || p.actionDigest !== expectedActionDigest
    || typeof p.principalId !== "string" || p.principalId.length === 0 || NON_HUMAN_ACTOR_ID_RE.test(p.principalId)
    || typeof p.exp !== "number" || !Number.isFinite(p.exp) || p.exp < nowMs
    || typeof p.jti !== "string" || p.jti.length === 0 || CONSUMED_PROOF_JTIS.has(p.jti)
    || typeof p.attestation !== "string" || !/^[0-9a-f]{64}$/.test(p.attestation)) {
    throwGateError("FORGED_OWNER_PEER");
  }
  const expected = computeProofAttestation({
    requestId: p.requestId,
    actionDigest: p.actionDigest,
    principalId: p.principalId,
    exp: p.exp,
    jti: p.jti,
  });
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(p.attestation, "utf8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throwGateError("FORGED_OWNER_PEER");
  }
  CONSUMED_PROOF_JTIS.set(p.jti, p.exp + PROOF_TTL_MS);
  return Object.freeze({ principalId: p.principalId });
}

export interface CompanionCapabilityGrantRequestServiceOptions {
  readonly requestStore: CompanionCapabilityGrantRequestStore;
  readonly grantStore: CompanionCapabilityGrantStore;
  readonly registryStore: CompanionCapabilityRegistryStore;
  readonly gateway: CompanionCapabilityGateway;
  readonly approvalTicketStore?: ApprovalTicketStore;
  /** Default ticket TTL for `submit()` when caller omits `ttlMs` (default 24h). */
  readonly approvalWaitTtlMs?: number;
  /** Invoked after a command enqueue transaction has COMMITTED (never inside the transaction). */
  readonly onCommandEnqueued?: (commandId: string) => void;
  readonly now?: () => string;
}

export interface CompanionCapabilityGrantRequestSubmitInput {
  readonly capabilityId: string;
  readonly scope: string;
  readonly callId: string;
  readonly agentId: string;
  readonly sessionId: string;
  readonly ttlMs?: number;
  /** P0-06: the exact tool arguments this ticket authorizes (persisted snapshot, never logged). */
  readonly args?: unknown;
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

export interface AuthorizeAndExecuteResult {
  readonly ticketId: string;
  readonly commandId: string;
  readonly actionDigest: string;
  readonly status: "consumed";
  readonly view: CompanionCapabilityGrantRequestView;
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
  return errResult<T>(code, MESSAGES[code] ?? "能力授权申请操作未完成，请稍后重试。");
}

function parseBindingValue(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= LIMITS.bindingMaxChars
    && value === value.trim() && value.isWellFormed() && !UNSAFE_CONTROL_RE.test(value)
    && !/\s/u.test(value);
}

type ParsedBinding = CompanionCapabilityGrantRequestBinding;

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

function ticketBindingMatches(ticket: ApprovalTicketRecord, binding: ParsedBinding): boolean {
  const env = parseTicketArgsEnvelope(ticket.argsJson);
  return ticket.capabilityId === binding.capabilityId
    && (env.scope ?? "") === binding.scope
    && ticket.callId === binding.callId
    && ticket.agentId === binding.agentId
    && ticket.sessionId === binding.sessionId;
}

function bindingMatches(record: CompanionCapabilityGrantRequestRecord, binding: ParsedBinding): boolean {
  return record.capabilityId === binding.capabilityId
    && record.scope === binding.scope
    && record.callId === binding.callId
    && record.agentId === binding.agentId
    && record.sessionId === binding.sessionId;
}

function toViewFromTicket(ticket: ApprovalTicketRecord): CompanionCapabilityGrantRequestView {
  const env = parseTicketArgsEnvelope(ticket.argsJson);
  return Object.freeze({
    requestId: ticket.id,
    capabilityId: ticket.capabilityId,
    scope: env.scope ?? "",
    callId: ticket.callId,
    agentId: ticket.agentId,
    sessionId: ticket.sessionId,
    requestedAt: ticket.requestedAt,
    expiresAt: ticket.expiresAt,
    state: ticket.status,
    decidedAt: ticket.decidedAt,
    grantExpiresAt: null,
    consumedAt: ticket.consumedAt,
  });
}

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

/**
 * P0-06/O2: human-readable summary for a submit ticket. Only the scope, the argument key names
 * and a short digest are shown — never argument values (which may carry secrets).
 */
function describeSubmitSummary(scope: string, args: unknown): string {
  let digest = "";
  try { digest = sha256Hex(canonicalJson(args)); } catch { digest = ""; }
  const keys = (typeof args === "object" && args !== null && !Array.isArray(args))
    ? Object.keys(args as Record<string, unknown>).slice(0, 6)
    : [];
  const keyPart = keys.length > 0 ? `；参数键 ${keys.join("、")}` : "";
  const digestPart = digest.length >= 12 ? `；参数摘要 ${digest.slice(0, 12)}` : "";
  return `能力调用授权确认（${scope}${keyPart}${digestPart}）`;
}

function ticketDbOf(store: ApprovalTicketStore): SqlDatabase {
  const db = storeDatabaseOf(store);
  if (!db) throw new Error("ApprovalTicketStore is not bound to a SqlDatabase");
  return db;
}

export class CompanionCapabilityGrantRequestService {
  private readonly requestStore: CompanionCapabilityGrantRequestStore;
  private readonly grantStore: CompanionCapabilityGrantStore;
  private readonly registryStore: CompanionCapabilityRegistryStore;
  private readonly gateway: CompanionCapabilityGateway;
  private readonly ticketStore: ApprovalTicketStore | null;
  private readonly approvalWaitTtlMs: number;
  private readonly onCommandEnqueued: ((commandId: string) => void) | undefined;
  private readonly clock: () => string;
  private readonly auditSink: HumanGateAuditSink;
  private readonly vault = new Map<string, VaultEntry>();

  constructor(options: CompanionCapabilityGrantRequestServiceOptions) {
    if (!isPlainRecord(options)) throw new TypeError("CompanionCapabilityGrantRequestService options are required");
    if (options.now !== undefined && typeof options.now !== "function") throw new TypeError("now must be a function");
    this.requestStore = options.requestStore;
    this.grantStore = options.grantStore;
    this.registryStore = options.registryStore;
    this.gateway = options.gateway;
    this.clock = options.now ?? (() => new Date().toISOString());
    if (options.approvalWaitTtlMs !== undefined
      && (typeof options.approvalWaitTtlMs !== "number" || !Number.isSafeInteger(options.approvalWaitTtlMs)
        || options.approvalWaitTtlMs < 1 || options.approvalWaitTtlMs > MAX_APPROVAL_WAIT_TTL_MS)) {
      throw new TypeError("approvalWaitTtlMs is invalid");
    }
    this.approvalWaitTtlMs = options.approvalWaitTtlMs ?? DEFAULT_APPROVAL_WAIT_TTL_MS;

    let tickets = options.approvalTicketStore ?? null;
    if (!tickets) {
      const db = storeDatabaseOf(options.requestStore);
      if (db) {
        const exists = db.prepare(
          "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'sf_capability_approval_tickets'",
        ).get();
        if (exists) tickets = new ApprovalTicketStore(db, { now: this.clock });
      }
    }
    this.ticketStore = tickets;
    this.onCommandEnqueued = options.onCommandEnqueued;
    const db = tickets ? ticketDbOf(tickets) : storeDatabaseOf(options.requestStore);
    this.auditSink = tickets
      ? tickets.auditSink
      : {
        appendAudit: (entry) => {
          if (!db) return { auditId: "audit_unavailable" };
          const auditId = `audit_${randomBytes(12).toString("hex")}`;
          db.prepare(`
            INSERT INTO sf_audit (
              audit_id, ts, actor_kind, actor_id, action, target_kind, target_id,
              decision, reason, trace_id, event_id, on_behalf_of, recorded_by, delegation_ref
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)
          `).run(
            auditId, this.nowValue()?.iso ?? new Date().toISOString(), entry.actorKind, entry.actorId,
            entry.action, entry.targetKind, entry.targetId, entry.decision, entry.reason, entry.traceId,
            entry.onBehalfOf ?? null, entry.recordedBy ?? "dsh-superfish", entry.delegationRef ?? null,
          );
          return { auditId };
        },
      };
  }

  /** Whether new requests are routed to `sf_capability_approval_tickets`. */
  usesApprovalTickets(): boolean {
    return this.ticketStore !== null;
  }

  private ownerId(): string {
    try {
      return this.requestStore.getBinding().ownerId;
    } catch {
      return "owner";
    }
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

  vaultSize(): number {
    return this.vault.size;
  }

  /**
   * Requester surface: record one pending request. Never issues a grant or calls a handler.
   * In ticket mode writes ONLY `sf_capability_approval_tickets`.
   */
  submit(input: CompanionCapabilityGrantRequestSubmitInput): DomainResult<CompanionCapabilityGrantRequestView> {
    const tickets = this.ticketStore;
    if (!tickets) return this.submitLegacy(input);
    try {
      if (!isPlainRecord(input)) return fail("GRANT_REQUEST_INVALID");
      for (const key of Object.keys(input)) {
        if (!SUBMIT_KEYS.has(key)) return fail("GRANT_REQUEST_INVALID");
      }
      const capabilityId = input.capabilityId;
      if (typeof capabilityId !== "string" || !CAPABILITY_ID_RE.test(capabilityId)) return fail("GRANT_REQUEST_INVALID");
      const scope = input.scope;
      if (typeof scope !== "string" || !SCOPE_TOKEN_RE.test(scope)) return fail("GRANT_REQUEST_INVALID");
      const { callId, agentId, sessionId } = input;
      if (!parseBindingValue(callId) || !parseBindingValue(agentId) || !parseBindingValue(sessionId)) {
        return fail("GRANT_REQUEST_INVALID");
      }
      const ttlMs = input.ttlMs === undefined
        ? this.approvalWaitTtlMs
        : (typeof input.ttlMs === "number" && Number.isSafeInteger(input.ttlMs) && input.ttlMs >= 1 && input.ttlMs <= MAX_APPROVAL_WAIT_TTL_MS
          ? input.ttlMs : NaN);
      if (!Number.isFinite(ttlMs)) return fail("GRANT_REQUEST_INVALID");
      const now = this.nowValue();
      if (!now) return fail("GRANT_REQUEST_INVALID");

      const manifest = this.registryStore.getCapability(capabilityId);
      if (!manifest) return fail("GRANT_REQUEST_NOT_FOUND");
      const decision = this.registryStore.resolveCapabilityPolicy(capabilityId, { scope, now: now.iso });
      if (decision.outcome === "deny") return fail("GRANT_REQUEST_POLICY_DENIED");
      if (decision.outcome === "auto_allowed") return fail("GRANT_REQUEST_NOT_REQUIRED");
      if (decision.outcome !== "owner_confirm") return fail("GRANT_REQUEST_UNSUPPORTED");

      tickets.sweepExpiredTickets(now.iso);
      this.purgeVault(now.ms);

      const ownerId = this.ownerId();
      const existing = tickets.findByCallKey(sessionId, callId, ownerId);
      if (existing) {
        if (existing.capabilityId !== capabilityId || existing.agentId !== agentId) return fail("GRANT_REQUEST_CONFLICT");
        return okResult(toViewFromTicket(existing));
      }
      const pendingAll = tickets.list({ status: "pending", ownerId, limit: 500 });
      if (pendingAll.length >= LIMITS.pendingMaxPerOwner) return fail("GRANT_REQUEST_LIMIT_EXCEEDED");
      if (pendingAll.filter((t) => t.sessionId === sessionId).length >= LIMITS.pendingMaxPerSession) {
        return fail("GRANT_REQUEST_LIMIT_EXCEEDED");
      }
      const ticketArgs = input.args === undefined ? {} : input.args;
      const created = tickets.createPendingTicket({
        ownerId,
        sessionId,
        agentId,
        callId,
        capabilityId,
        scope,
        args: ticketArgs,
        summaryZh: describeSubmitSummary(scope, ticketArgs),
        riskClass: manifest.riskClass,
        requestedAt: now.iso,
        ttlMs,
      });
      return okResult(toViewFromTicket(created));
    } catch (error) {
      if (error instanceof ApprovalTicketError && error.code === "TICKET_ARGS_TOO_LARGE") return fail("GRANT_REQUEST_INVALID");
      return fail("GRANT_REQUEST_STORAGE_FAILED");
    }
  }

  private submitLegacy(input: CompanionCapabilityGrantRequestSubmitInput): DomainResult<CompanionCapabilityGrantRequestView> {
    let ttlMs: number;
    let now: { readonly iso: string; readonly ms: number };
    try {
      if (!isPlainRecord(input)) return fail("GRANT_REQUEST_INVALID");
      for (const key of Object.keys(input)) if (!SUBMIT_KEYS.has(key)) return fail("GRANT_REQUEST_INVALID");
      const { capabilityId, scope, callId, agentId, sessionId } = input;
      if (typeof capabilityId !== "string" || !CAPABILITY_ID_RE.test(capabilityId)) return fail("GRANT_REQUEST_INVALID");
      if (typeof scope !== "string" || !SCOPE_TOKEN_RE.test(scope)) return fail("GRANT_REQUEST_INVALID");
      if (!parseBindingValue(callId) || !parseBindingValue(agentId) || !parseBindingValue(sessionId)) return fail("GRANT_REQUEST_INVALID");
      if (input.ttlMs === undefined) ttlMs = LIMITS.ttlMsDefault;
      else if (typeof input.ttlMs !== "number" || !Number.isSafeInteger(input.ttlMs) || input.ttlMs < 1 || input.ttlMs > LIMITS.ttlMsMax) {
        return fail("GRANT_REQUEST_INVALID");
      } else ttlMs = input.ttlMs;
      const parsedNow = this.nowValue();
      if (!parsedNow) return fail("GRANT_REQUEST_INVALID");
      now = parsedNow;
    } catch {
      return fail("GRANT_REQUEST_INVALID");
    }
    try {
      const manifest = this.registryStore.getCapability(input.capabilityId);
      if (!manifest) return fail("GRANT_REQUEST_NOT_FOUND");
      const decision = this.registryStore.resolveCapabilityPolicy(input.capabilityId, { scope: input.scope, now: now.iso });
      if (decision.outcome === "deny") return fail("GRANT_REQUEST_POLICY_DENIED");
      if (decision.outcome === "auto_allowed") return fail("GRANT_REQUEST_NOT_REQUIRED");
      if (decision.outcome !== "owner_confirm" || !isSafeReadOnlyManifest(manifest)) return fail("GRANT_REQUEST_UNSUPPORTED");
      this.requestStore.expireDue(now.iso);
      this.purgeVault(now.ms);
      const existing = this.requestStore.findByCallKey(input.sessionId, input.callId);
      if (existing) {
        if (existing.capabilityId !== input.capabilityId || existing.scope !== input.scope) return fail("GRANT_REQUEST_CONFLICT");
        return okResult(toCompanionCapabilityGrantRequestView(existing));
      }
      if (this.requestStore.countPending() >= LIMITS.pendingMaxPerOwner) return fail("GRANT_REQUEST_LIMIT_EXCEEDED");
      if (this.requestStore.countPendingBySession(input.sessionId) >= LIMITS.pendingMaxPerSession) {
        return fail("GRANT_REQUEST_LIMIT_EXCEEDED");
      }
      const inserted = this.requestStore.insertPending({
        capabilityId: input.capabilityId, scope: input.scope, callId: input.callId,
        agentId: input.agentId, sessionId: input.sessionId,
        requestedAt: now.iso, expiresAt: new Date(now.ms + ttlMs).toISOString(),
      });
      if (!inserted.ok) {
        return fail(inserted.code === "GRANT_REQUEST_CONFLICT" ? "GRANT_REQUEST_CONFLICT" : "GRANT_REQUEST_INVALID");
      }
      return okResult(toCompanionCapabilityGrantRequestView(inserted.data));
    } catch {
      return fail("GRANT_REQUEST_STORAGE_FAILED");
    }
  }

  /** Requester surface: turn/flow abort closes pending ticket as `REQUEST_ABORTED` (runtime, never human). */
  cancel(requestId: string, binding: CompanionCapabilityGrantRequestBinding): DomainResult<CompanionCapabilityGrantRequestView> {
    if (typeof requestId !== "string" || !REQUEST_ID_RE.test(requestId)) return fail("GRANT_REQUEST_NOT_FOUND");
    const parsedBinding = parseBindingObject(binding);
    if (!parsedBinding) return fail("GRANT_REQUEST_BINDING_MISMATCH");
    const now = this.nowValue();
    if (!now) return fail("GRANT_REQUEST_INVALID");
    if (this.ticketStore) {
      try {
        const ticket = this.ticketStore.get(requestId);
        if (!ticket) return fail("GRANT_REQUEST_NOT_FOUND");
        if (ticket.status === "expired") return fail("GRANT_REQUEST_EXPIRED");
        if (ticket.status !== "pending") return fail("GRANT_REQUEST_NOT_PENDING");
        if (!ticketBindingMatches(ticket, parsedBinding)) return fail("GRANT_REQUEST_BINDING_MISMATCH");
        const closed = this.ticketStore.closePendingTicket(requestId, "REQUEST_ABORTED", { nowIso: now.iso });
        if (!closed.changed || !closed.ticket) return fail("GRANT_REQUEST_NOT_PENDING");
        return okResult(toViewFromTicket(closed.ticket));
      } catch {
        return fail("GRANT_REQUEST_STORAGE_FAILED");
      }
    }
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

  /** Requester surface read. Pure read: never mutates `0043` or tickets as a side effect. */
  get(requestId: string): CompanionCapabilityGrantRequestView | null {
    if (typeof requestId !== "string" || !REQUEST_ID_RE.test(requestId)) return null;
    if (this.ticketStore) {
      const ticket = this.ticketStore.get(requestId);
      return ticket ? toViewFromTicket(ticket) : null;
    }
    const record = this.requestStore.get(requestId);
    return record ? toCompanionCapabilityGrantRequestView(record) : null;
  }

  /** Internal host read of a new-ticket record (never exposes plaintext tokens). */
  getTicket(ticketId: string): ApprovalTicketRecord | null {
    return this.ticketStore?.get(ticketId) ?? null;
  }

  /** Persisted command outcome for an already-approved ticket (read-only, never executes). */
  getTicketExecutionResult(ticketId: string): ReturnType<ApprovalTicketStore["getTicketExecutionResult"]> {
    return this.ticketStore ? this.ticketStore.getTicketExecutionResult(ticketId) : null;
  }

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
      if (this.ticketStore) {
        this.ticketStore.sweepExpiredTickets(now.iso);
        const mappedStatus = state === "allowed" ? "consumed" : state;
        const rows = this.ticketStore.list({
          status: mappedStatus as ApprovalTicketRecord["status"],
          limit: 500,
          offset: 0,
          ownerId: this.ownerId(),
        }).slice(offset, offset + limit);
        const data = Object.freeze({
          pendingCount: this.ticketStore.countPending(),
          items: Object.freeze(rows.map(toViewFromTicket)),
        });
        return Object.freeze({ ...okResult(data), ...data }) as DomainResult<CompanionCapabilityGrantRequestListResult>;
      }
      this.requestStore.expireDue(now.iso);
      this.purgeVault(now.ms);
      const listed = this.requestStore.list({ state: state as never, limit, offset });
      if (!listed.ok) return fail("GRANT_REQUEST_INVALID");
      const data = Object.freeze({
        pendingCount: this.requestStore.countPending(),
        items: Object.freeze(listed.data.map(toCompanionCapabilityGrantRequestView)),
      });
      return Object.freeze({ ...okResult(data), ...data }) as DomainResult<CompanionCapabilityGrantRequestListResult>;
    } catch {
      return fail("GRANT_REQUEST_STORAGE_FAILED");
    }
  }

  /**
   * Shared HTTP human-gate verification. Identity comes ONLY from WeakMap via `readVerifiedOwnerContext`
   * after `rctx.requireOwner()` returns true. `options.proof` (when supplied) must pass `verifyOwnerProof`.
   */
  private verifyHttpOwnerDecision(
    rctx: unknown,
    targetId: string,
    actionDigest: string,
    action: string,
    options?: { readonly note?: string; readonly proof?: unknown },
  ): string {
    if (typeof rctx !== "object" || rctx === null || typeof (rctx as RouteContext).requireOwner !== "function") {
      throwGateError("FORGED_OWNER_PEER");
    }
    if (!(rctx as RouteContext).requireOwner()) {
      throwGateError("FORGED_OWNER_PEER");
    }
    const verified = readVerifiedOwnerContext(rctx);
    if (!verified) throwGateError("FORGED_OWNER_PEER");
    // R1: a WeakMap brand alone is not enough — the context must also be backed by a genuine
    // Node HTTP request/response pair (a pure-JS createRouteContext literal never brands).
    if (!isVerifiedOwnerHttpContext(rctx)) throwGateError("FORGED_OWNER_PEER");
    const proof = options && options.proof !== undefined
      ? options.proof
      : issueOwnerDecisionProof(rctx, targetId, actionDigest);
    const checked = verifyOwnerProof(proof, targetId, actionDigest);
    if (checked.principalId !== verified.principalId) throwGateError("FORGED_OWNER_PEER");

    const delegationRef = `human_gate:${action}:${targetId}`;
    const gate = assertHumanGate(this.auditSink, {
      actorId: verified.principalId,
      actorKind: "human",
      humanApprovalVerified: true,
      attribution: {
        actorKind: "human",
        actorId: verified.principalId,
        onBehalfOf: "human:owner",
        recordedBy: OWNER_PROOF_RECORDED_BY,
        delegationRef,
      },
    }, {
      action,
      targetKind: "capability_approval_ticket",
      targetId,
      denyMessage: "能力授权操作需要通过人门确认。",
      denyCode: "HUMAN_GATE_REQUIRED",
      recordedBy: OWNER_PROOF_RECORDED_BY,
      delegationRef,
    });
    if (!gate.ok) {
      const denyCode = (gate.result as { readonly code?: string }).code;
      throwGateError(typeof denyCode === "string" && denyCode.length > 0 ? denyCode : "HUMAN_GATE_REQUIRED");
    }
    return verified.principalId;
  }

  private executeTicketAuthorization(requestId: string, principalId: string, nowIso: string): DomainResult<{ ticket: ApprovalTicketRecord; commandId: string }> {
    const tickets = this.ticketStore!;
    const db = ticketDbOf(tickets);
    try {
      const out = inImmediateTx(db, () => tickets.consumeTicketAndEnqueueCommandTx({
        ticketId: requestId,
        humanActorId: principalId,
        nowIso,
      }));
      return okResult({ ticket: out.ticket, commandId: out.command.commandId });
    } catch (error) {
      if (error instanceof ApprovalTicketError) {
        return errResult(error.code, MESSAGES[error.code] ?? "票据已被处理或已过期。");
      }
      return fail("GRANT_REQUEST_STORAGE_FAILED");
    }
  }

  /**
   * HTTP boundary owner decision (`allow` | `deny`). Only referenced from this service and
   * `src/host/routes/`. Never accepts a free-form `body.actor`.
   */
  decideFromAuthenticatedOwnerRoute(
    rctx: RouteContext,
    requestId: string,
    decision: "allow" | "deny",
    options?: { readonly note?: string; readonly proof?: unknown },
  ): DomainResult<CompanionCapabilityGrantRequestView> {
    if (decision !== "allow" && decision !== "deny") return fail("GRANT_REQUEST_INVALID");
    const now = this.nowValue();
    if (!now) return fail("GRANT_REQUEST_INVALID");
    const tickets = this.ticketStore;
    if (decision === "allow") {
      const authorized = this.authorizeAndExecuteFromOwnerRoute(rctx, requestId, options);
      return authorized.ok
        ? okResult(authorized.data.view)
        : errResult(authorized.code, authorized.message);
    }
    const ticket = tickets && typeof requestId === "string" ? tickets.get(requestId) : null;
    const actionDigest = ticket ? ticket.actionDigest : sha256Hex(`missing-ticket:${String(requestId)}`);
    const principalId = this.verifyHttpOwnerDecision(
      rctx, String(requestId), actionDigest, "capability_grant_decide", options,
    );

    if (!tickets || !ticket || !REQUEST_ID_RE.test(requestId)) return fail("GRANT_REQUEST_NOT_FOUND");
    if (ticket.status !== "pending") return fail("GRANT_REQUEST_NOT_PENDING");
    const closed = tickets.closePendingTicket(requestId, "OWNER_DENIED", { nowIso: now.iso, humanActorId: principalId });
    if (!closed.changed || !closed.ticket) return fail("GRANT_REQUEST_NOT_PENDING");
    return okResult(toViewFromTicket(closed.ticket));
  }

  /**
   * P0-06 HTTP boundary authorize-and-execute entry. Atomically consumes the ticket, enqueues one
   * persistent command and writes the hash-chain/audit rows inside one `inImmediateTx`.
   */
  authorizeAndExecuteFromOwnerRoute(
    rctx: RouteContext,
    ticketId: string,
    options?: { readonly note?: string; readonly proof?: unknown },
  ): DomainResult<AuthorizeAndExecuteResult> {
    const now = this.nowValue();
    if (!now) return fail("GRANT_REQUEST_INVALID");
    const tickets = this.ticketStore;
    if (!tickets) return fail("GRANT_REQUEST_UNSUPPORTED");
    const ticket = typeof ticketId === "string" ? tickets.get(ticketId) : null;
    const expectedDigest = ticket ? ticket.actionDigest : sha256Hex(`missing-ticket:${String(ticketId)}`);
    const principalId = this.verifyHttpOwnerDecision(
      rctx, String(ticketId), expectedDigest, "capability_authorize_and_execute", options,
    );
    if (!ticket || ticket.actionDigest !== expectedDigest) return fail("GRANT_REQUEST_NOT_FOUND");
    let recomputedDigest: string;
    try {
      recomputedDigest = recomputeTicketActionDigest(ticket);
    } catch {
      // Y2: a malformed args envelope must surface as a standard DomainResult, never a raw throw.
      return errResult("INVALID_TICKET_ARGS", "授权票据的参数信封无效，已拒绝执行。");
    }
    if (recomputedDigest !== ticket.actionDigest) {
      return errResult("GRANT_ARGUMENT_MISMATCH", "授权参数摘要不一致，已拒绝执行。");
    }
    const executed = this.executeTicketAuthorization(ticketId, principalId, now.iso);
    if (!executed.ok) return executed;
    try { this.onCommandEnqueued?.(executed.data.commandId); } catch { /* durable queue */ }
    const updated = executed.data.ticket;
    return okResult({
      ticketId,
      commandId: executed.data.commandId,
      actionDigest: updated.actionDigest,
      status: "consumed",
      view: toViewFromTicket(updated),
    });
  }

  /** Owner HTTP cancel: `OWNER_CANCELLED` with `closed_by_kind='human'` and WeakMap principal id. */
  cancelFromAuthenticatedOwnerRoute(
    rctx: RouteContext,
    requestId: string,
    options?: { readonly note?: string; readonly proof?: unknown },
  ): DomainResult<CompanionCapabilityGrantRequestView> {
    const now = this.nowValue();
    if (!now) return fail("GRANT_REQUEST_INVALID");
    const tickets = this.ticketStore;
    const ticket = tickets && typeof requestId === "string" ? tickets.get(requestId) : null;
    const expectedDigest = ticket ? ticket.actionDigest : sha256Hex(`missing-ticket:${String(requestId)}`);
    const principalId = this.verifyHttpOwnerDecision(
      rctx, String(requestId), expectedDigest, "capability_owner_cancel", options,
    );
    if (!tickets || !ticket || !REQUEST_ID_RE.test(requestId)) return fail("GRANT_REQUEST_NOT_FOUND");
    if (ticket.status !== "pending") return fail("GRANT_REQUEST_NOT_PENDING");
    const closed = tickets.closePendingTicket(requestId, "OWNER_CANCELLED", { nowIso: now.iso, humanActorId: principalId });
    if (!closed.changed || !closed.ticket) return fail("GRANT_REQUEST_NOT_PENDING");
    return okResult(toViewFromTicket(closed.ticket));
  }

  expireDue(now?: string): CompanionCapabilityGrantRequestExpireResult {
    const parsed = this.nowValue(now);
    if (!parsed) return { expiredPending: 0, expiredAllowed: 0 };
    if (this.ticketStore) {
      const expiredPending = this.ticketStore.sweepExpiredTickets(parsed.iso);
      return { expiredPending, expiredAllowed: 0 };
    }
    const counts = this.requestStore.expireDue(parsed.iso);
    this.purgeVault(parsed.ms);
    return counts;
  }

  /**
   * Runtime wait-window timeout close: the loop's local wait ended with `cancelled`, so the
   * still-pending ticket is closed now as APPROVAL_TIMEOUT (runtime, no human actor) — a late
   * "allow" click can never approve it and the pump can never execute it.
   */
  closePendingTicketOnWaitTimeout(requestId: string): DomainResult<CompanionCapabilityGrantRequestView> {
    if (typeof requestId !== "string" || !REQUEST_ID_RE.test(requestId)) return fail("GRANT_REQUEST_NOT_FOUND");
    const now = this.nowValue();
    if (!now) return fail("GRANT_REQUEST_INVALID");
    if (!this.ticketStore) return fail("GRANT_REQUEST_UNSUPPORTED");
    try {
      const ticket = this.ticketStore.get(requestId);
      if (!ticket) return fail("GRANT_REQUEST_NOT_FOUND");
      if (ticket.status !== "pending") return fail("GRANT_REQUEST_NOT_PENDING");
      const closed = this.ticketStore.expirePendingTicketOnWaitTimeout(requestId, now.iso);
      if (!closed.changed || !closed.ticket) return fail("GRANT_REQUEST_NOT_PENDING");
      return okResult(toViewFromTicket(closed.ticket));
    } catch {
      return fail("GRANT_REQUEST_STORAGE_FAILED");
    }
  }

  /**
   * Legacy grant redemption for databases without the new ticket table. In ticket mode a ticket is
   * executed by the persistent command queue (`CapabilityExecutionPump`), never by grant redeem.
   */
  async redeemForToolCall(
    requestId: string,
    binding: CompanionCapabilityGrantRequestBinding,
  ): Promise<DomainResult<CompanionCapabilityGatewayExecuted>> {
    if (this.ticketStore) {
      return fail("GRANT_REQUEST_UNSUPPORTED");
    }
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
        } catch { /* best effort */ }
        this.vault.delete(requestId);
      }
      return result;
    } catch {
      return fail("GRANT_REQUEST_STORAGE_FAILED");
    }
  }

  reconcile(now?: string): CompanionCapabilityGrantRequestReconcileCounts {
    const parsed = this.nowValue(now);
    if (!parsed) throw new Error("reconcile now is invalid");
    if (this.ticketStore) {
      this.ticketStore.sweepExpiredTickets(parsed.iso);
      return Object.freeze({
        linkViolations: 0, fieldViolations: 0, consumptionViolations: 0, auditViolations: 0,
        ghostGrants: 0, pendingOverdue: 0, allowedOverdue: 0, secretViolations: 0,
      });
    }
    this.requestStore.expireDue(parsed.iso);
    this.purgeVault(parsed.ms);
    try {
      const page = this.requestStore.list({ state: "allowed", limit: LIMITS.listMaxLimit, offset: 0 });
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
    } catch { /* reported via reconcileCounts below */ }
    return this.requestStore.reconcileCounts(parsed.iso);
  }
}

// ---------------------------------------------------------------------------------------------
// Compile-time isolation guards (scripts/typecheck.mjs includes all of src/**/*.ts).
// These type-only `@ts-expect-error` aliases are erased at runtime; they flip into an
// "unused directive" tsc error the moment anyone adds a human-gate decision method to the
// EngineForTools / EngineForPanel surfaces.
// ---------------------------------------------------------------------------------------------
type __OwnerGateToolsNoDecideAsOwner =
  // @ts-expect-error EngineForTools must not expose human-gate decision methods
  import("../domain/engine.ts").EngineForTools["decideAsOwner"];
type __OwnerGateToolsNoDecideFromAuthenticatedOwnerRoute =
  // @ts-expect-error EngineForTools must not expose human-gate decision methods
  import("../domain/engine.ts").EngineForTools["decideFromAuthenticatedOwnerRoute"];
type __OwnerGateToolsNoIssueOwnerDecisionProof =
  // @ts-expect-error EngineForTools must not expose human-gate proof issuance
  import("../domain/engine.ts").EngineForTools["issueOwnerDecisionProof"];
type __OwnerGatePanelNoDecideAsOwner =
  // @ts-expect-error EngineForPanel must not expose human-gate decision methods
  import("../domain/engine.ts").EngineForPanel["decideAsOwner"];
type __OwnerGatePanelNoDecideFromAuthenticatedOwnerRoute =
  // @ts-expect-error EngineForPanel must not expose human-gate decision methods
  import("../domain/engine.ts").EngineForPanel["decideFromAuthenticatedOwnerRoute"];
type __OwnerGatePanelNoIssueOwnerDecisionProof =
  // @ts-expect-error EngineForPanel must not expose human-gate proof issuance
  import("../domain/engine.ts").EngineForPanel["issueOwnerDecisionProof"];
