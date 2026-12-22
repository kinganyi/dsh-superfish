/**
 * Companion capability owner-grant request ledger store (control database, migration 0043 / v58).
 *
 * Host-trusted persistence for the "waiting for the owner to decide" request record. Rows carry
 * ids and closed enums and timestamps only. The store is bound to one owner id: every SELECT and
 * every conditional UPDATE is owner-scoped and never trusts a caller-provided owner.
 *
 * All state changes are conditional single-row UPDATEs (`WHERE id = ? AND state = ?`) and rely on
 * the migration's CHECK constraints and insert / update / no-delete triggers as the final guard.
 */
import { randomBytes } from "node:crypto";
import {
  COMPANION_CAPABILITY_GRANT_REQUEST_LIMITS as LIMITS,
  COMPANION_CAPABILITY_GRANT_REQUEST_MESSAGES as MESSAGES,
  isCompanionCapabilityGrantRequestCloseReason,
  isCompanionCapabilityGrantRequestState,
  type CompanionCapabilityGrantRequestCloseReason,
  type CompanionCapabilityGrantRequestRecord,
  type CompanionCapabilityGrantRequestState,
} from "../domain/companion-capability-grant-request.ts";
import { errResult, okResult, type DomainResult } from "../domain/types.ts";
import { ensureMigrations } from "./migrator.ts";
import { inImmediateTx, type SqlDatabase } from "./sqlite-engine.ts";
import { registerStoreDatabase } from "./store-database.ts";

type Row = Record<string, unknown>;

const REQUEST_ID_RE = /^crq_[A-Za-z0-9_-]{1,124}$/;
const CAPABILITY_ID_RE = /^cp_[A-Za-z0-9_-]{1,125}$/;
const SCOPE_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,127}$/;
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const UNSAFE_CONTROL_RE = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/u;
const LIST_KEYS = new Set(["state", "limit", "offset"]);
const INSERT_KEYS = new Set([
  "capabilityId", "scope", "callId", "agentId", "sessionId", "requestedAt", "expiresAt",
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function invalid(message: string): never {
  throw new Error(`GRANT_REQUEST_INVALID:${message}`);
}

function parseBinding(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > LIMITS.bindingMaxChars
    || value !== value.trim() || !value.isWellFormed() || UNSAFE_CONTROL_RE.test(value)
    || /\s/u.test(value)) {
    invalid(`${field} is invalid`);
  }
  return value;
}

function parseRequestId(value: unknown): string | null {
  if (typeof value !== "string" || value.length > LIMITS.idMaxChars) return null;
  return REQUEST_ID_RE.test(value) ? value : null;
}

function parseState(value: unknown): CompanionCapabilityGrantRequestState {
  if (!isCompanionCapabilityGrantRequestState(value)) invalid("state is invalid");
  return value;
}

function parseIso(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length !== 24 || value !== value.trim()
    || !ISO_UTC_RE.test(value) || !Number.isFinite(Date.parse(value))) {
    invalid(`${field} is invalid`);
  }
  return value;
}

function assertKnownKeys(input: unknown, allowed: ReadonlySet<string>, label: string): Record<string, unknown> {
  if (!isPlainRecord(input)) invalid(`${label} must be a plain object`);
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) invalid(`${label} contains an unknown field`);
  }
  return input;
}

function asRecord(row: Row): CompanionCapabilityGrantRequestRecord {
  const state = String(row.state);
  if (!isCompanionCapabilityGrantRequestState(state)) {
    throw new Error("GRANT_REQUEST_STORAGE_FAILED:stored grant request is invalid");
  }
  const closeRaw = row.close_reason === null || row.close_reason === undefined ? null : String(row.close_reason);
  if (closeRaw !== null && !isCompanionCapabilityGrantRequestCloseReason(closeRaw)) {
    throw new Error("GRANT_REQUEST_STORAGE_FAILED:stored grant request is invalid");
  }
  return Object.freeze({
    seq: Number(row.seq),
    requestId: String(row.id),
    capabilityId: String(row.capability_id),
    scope: String(row.scope),
    callId: String(row.call_id),
    agentId: String(row.agent_id),
    sessionId: String(row.session_id),
    requestedAt: String(row.requested_at),
    expiresAt: String(row.expires_at),
    state,
    decidedAt: row.decided_at === null || row.decided_at === undefined ? null : String(row.decided_at),
    grantRef: row.grant_ref === null || row.grant_ref === undefined ? null : String(row.grant_ref),
    grantExpiresAt: row.grant_expires_at === null || row.grant_expires_at === undefined ? null : String(row.grant_expires_at),
    consumedAt: row.consumed_at === null || row.consumed_at === undefined ? null : String(row.consumed_at),
    lastAuditId: row.last_audit_id === null || row.last_audit_id === undefined ? null : String(row.last_audit_id),
    closeReason: closeRaw as CompanionCapabilityGrantRequestCloseReason | null,
  });
}

const SAFE_REQUEST_COLUMNS = [
  "seq", "id", "capability_id", "scope", "call_id", "agent_id", "session_id", "requested_at",
  "expires_at", "state", "decided_at", "grant_ref", "grant_expires_at", "consumed_at",
  "last_audit_id", "close_reason",
].join(", ");

export interface CompanionCapabilityGrantRequestStoreOptions {
  readonly ownerId: string;
  readonly now?: () => string;
  /** Request id factory; defaults to `crq_` + 32 random bytes base64url (256-bit). */
  readonly newId?: () => string;
}

export interface InsertCompanionCapabilityGrantRequestInput {
  readonly capabilityId: string;
  readonly scope: string;
  readonly callId: string;
  readonly agentId: string;
  readonly sessionId: string;
  readonly requestedAt: string;
  readonly expiresAt: string;
}

export interface CompanionCapabilityGrantRequestListOptions {
  readonly state?: CompanionCapabilityGrantRequestState;
  readonly limit?: number;
  readonly offset?: number;
}

export interface CompanionCapabilityGrantRequestExpireCounts {
  readonly expiredPending: number;
  readonly expiredAllowed: number;
}

export interface CompanionCapabilityGrantRequestReconcileCounts {
  readonly linkViolations: number;
  readonly fieldViolations: number;
  readonly consumptionViolations: number;
  readonly auditViolations: number;
  readonly ghostGrants: number;
  readonly pendingOverdue: number;
  readonly allowedOverdue: number;
  readonly secretViolations: number;
}

export class CompanionCapabilityGrantRequestStore {
  private readonly db: SqlDatabase;
  private readonly ownerId: string;
  private readonly now: () => string;
  private readonly newId: () => string;

  constructor(db: SqlDatabase, options: CompanionCapabilityGrantRequestStoreOptions) {
    if (!isPlainRecord(options)) invalid("CompanionCapabilityGrantRequestStore options are required");
    if (options.now !== undefined && typeof options.now !== "function") invalid("now must be a function");
    if (options.newId !== undefined && typeof options.newId !== "function") invalid("newId must be a function");
    if (typeof options.ownerId !== "string" || options.ownerId.length === 0
      || options.ownerId.length > 128 || options.ownerId !== options.ownerId.trim()
      || !options.ownerId.isWellFormed() || /\s/u.test(options.ownerId) || UNSAFE_CONTROL_RE.test(options.ownerId)) {
      invalid("ownerId is invalid");
    }
    this.db = db;
    this.ownerId = options.ownerId;
    this.now = options.now ?? (() => new Date().toISOString());
    this.newId = options.newId ?? (() => `crq_${randomBytes(32).toString("base64url")}`);
    ensureMigrations(this.db, "control");
    registerStoreDatabase(this, db);
  }

  getBinding(): { readonly ownerId: string } {
    return { ownerId: this.ownerId };
  }

  private nextId(): string {
    let id: string;
    try {
      id = this.newId();
    } catch {
      throw new Error("GRANT_REQUEST_STORAGE_FAILED:request id generation failed");
    }
    if (typeof id !== "string" || id.length > LIMITS.idMaxChars || !REQUEST_ID_RE.test(id)) {
      throw new Error("GRANT_REQUEST_STORAGE_FAILED:request id generation failed");
    }
    return id;
  }

  private readByRequestId(requestId: string): CompanionCapabilityGrantRequestRecord | null {
    const raw = this.db.prepare(
      `SELECT ${SAFE_REQUEST_COLUMNS} FROM sf_companion_capability_grant_requests
        WHERE id = ? AND owner_id = ?`,
    ).get(requestId, this.ownerId);
    return raw ? asRecord(raw) : null;
  }

  /** Owner-scoped safe read; unknown and malformed ids both return null. */
  get(requestId: string): CompanionCapabilityGrantRequestRecord | null {
    const id = parseRequestId(requestId);
    if (id === null) return null;
    return this.readByRequestId(id);
  }

  /** Owner-scoped lookup by the permanent (owner, session, call) uniqueness key. */
  findByCallKey(sessionId: string, callId: string): CompanionCapabilityGrantRequestRecord | null {
    if (typeof sessionId !== "string" || typeof callId !== "string") return null;
    const raw = this.db.prepare(
      `SELECT ${SAFE_REQUEST_COLUMNS} FROM sf_companion_capability_grant_requests
        WHERE owner_id = ? AND session_id = ? AND call_id = ? LIMIT 1`,
    ).get(this.ownerId, sessionId, callId);
    return raw ? asRecord(raw) : null;
  }

  findByCall(sessionId: string, callId: string): CompanionCapabilityGrantRequestRecord | null {
    return this.findByCallKey(sessionId, callId);
  }

  /** State-filtered list (default pending) ordered expires_at ASC, seq ASC. Invalid options are a DomainResult error. */
  list(options: CompanionCapabilityGrantRequestListOptions = {}): DomainResult<readonly CompanionCapabilityGrantRequestRecord[]> {
    try {
      const v = assertKnownKeys(options, LIST_KEYS, "list options") as Record<string, unknown>;
      const state = v.state === undefined ? "pending" : parseState(v.state);
      const limit = v.limit === undefined ? LIMITS.listDefaultLimit : v.limit;
      const offset = v.offset === undefined ? 0 : v.offset;
      if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > LIMITS.listMaxLimit) {
        invalid("limit is invalid");
      }
      if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) invalid("offset is invalid");
      const rows = this.db.prepare(
        `SELECT ${SAFE_REQUEST_COLUMNS} FROM sf_companion_capability_grant_requests
          WHERE owner_id = ? AND state = ? ORDER BY expires_at ASC, seq ASC LIMIT ? OFFSET ?`,
      ).all(this.ownerId, state, limit, offset);
      return okResult(Object.freeze(rows.map(asRecord)));
    } catch (error) {
      return errResult("GRANT_REQUEST_INVALID", MESSAGES.GRANT_REQUEST_INVALID);
    }
  }

  countPending(): number {
    const row = this.db.prepare(
      "SELECT COUNT(*) AS n FROM sf_companion_capability_grant_requests WHERE owner_id = ? AND state = 'pending'",
    ).get(this.ownerId) as { n?: number } | undefined;
    return Number(row?.n ?? 0);
  }

  countPendingBySession(sessionId: string): number {
    const row = this.db.prepare(
      "SELECT COUNT(*) AS n FROM sf_companion_capability_grant_requests WHERE owner_id = ? AND session_id = ? AND state = 'pending'",
    ).get(this.ownerId, sessionId) as { n?: number } | undefined;
    return Number(row?.n ?? 0);
  }

  insertPending(input: InsertCompanionCapabilityGrantRequestInput): DomainResult<CompanionCapabilityGrantRequestRecord> {
    try {
      const v = assertKnownKeys(input, INSERT_KEYS, "insert input") as Record<string, unknown>;
      const capabilityId = v.capabilityId;
      const scope = v.scope;
      if (typeof capabilityId !== "string" || !CAPABILITY_ID_RE.test(capabilityId)) invalid("capabilityId is invalid");
      if (typeof scope !== "string" || !SCOPE_TOKEN_RE.test(scope)) invalid("scope is invalid");
      const callId = parseBinding(v.callId, "callId");
      const agentId = parseBinding(v.agentId, "agentId");
      const sessionId = parseBinding(v.sessionId, "sessionId");
      const requestedAt = parseIso(v.requestedAt, "requestedAt");
      const expiresAt = parseIso(v.expiresAt, "expiresAt");
      const id = this.nextId();
      const inserted = this.db.prepare(`
        INSERT INTO sf_companion_capability_grant_requests(
          id, owner_id, capability_id, scope, call_id, agent_id, session_id, requested_at, expires_at,
          state, decided_at, grant_ref, grant_expires_at, consumed_at, last_audit_id, close_reason
        ) VALUES (?,?,?,?,?,?,?,?,?,'pending',NULL,NULL,NULL,NULL,NULL,NULL)
      `).run(id, this.ownerId, capabilityId, scope, callId, agentId, sessionId, requestedAt, expiresAt);
      if (Number(inserted.changes) !== 1) {
        return errResult("GRANT_REQUEST_STORAGE_FAILED", MESSAGES.GRANT_REQUEST_STORAGE_FAILED);
      }
      return okResult(this.readByRequestId(id)!);
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      if (/UNIQUE constraint failed/i.test(message)) {
        return errResult("GRANT_REQUEST_CONFLICT", MESSAGES.GRANT_REQUEST_CONFLICT);
      }
      if (message.startsWith("GRANT_REQUEST_INVALID:") || /constraint failed|invalid|must start pending/i.test(message)) {
        return errResult("GRANT_REQUEST_INVALID", MESSAGES.GRANT_REQUEST_INVALID);
      }
      return errResult("GRANT_REQUEST_STORAGE_FAILED", MESSAGES.GRANT_REQUEST_STORAGE_FAILED);
    }
  }

  /**
   * Read-time expiry sweep: pending with expires_at <= now -> expired (REQUEST_EXPIRED), and
   * allowed with grant_expires_at <= now -> expired (GRANT_EXPIRED_UNUSED). Idempotent.
   */
  expireDue(nowIso: string): CompanionCapabilityGrantRequestExpireCounts {
    return inImmediateTx(this.db, () => {
      const pending = this.db.prepare(`
        UPDATE sf_companion_capability_grant_requests
           SET state = 'expired', close_reason = 'REQUEST_EXPIRED'
         WHERE owner_id = ? AND state = 'pending' AND expires_at <= ?
      `).run(this.ownerId, nowIso);
      const allowed = this.db.prepare(`
        UPDATE sf_companion_capability_grant_requests
           SET state = 'expired', close_reason = 'GRANT_EXPIRED_UNUSED'
         WHERE owner_id = ? AND state = 'allowed' AND grant_expires_at <= ?
      `).run(this.ownerId, nowIso);
      return {
        expiredPending: Number(pending.changes),
        expiredAllowed: Number(allowed.changes),
      };
    });
  }

  markAllowed(requestId: string, decidedAt: string, grantRef: string, grantExpiresAt: string): boolean {
    const changed = this.db.prepare(`
      UPDATE sf_companion_capability_grant_requests
         SET state = 'allowed', decided_at = ?, grant_ref = ?, grant_expires_at = ?
       WHERE id = ? AND owner_id = ? AND state = 'pending'
    `).run(decidedAt, grantRef, grantExpiresAt, requestId, this.ownerId);
    return Number(changed.changes) === 1;
  }

  markDenied(requestId: string, decidedAt: string): boolean {
    const changed = this.db.prepare(`
      UPDATE sf_companion_capability_grant_requests
         SET state = 'denied', decided_at = ?, close_reason = 'OWNER_DENIED'
       WHERE id = ? AND owner_id = ? AND state = 'pending'
    `).run(decidedAt, requestId, this.ownerId);
    return Number(changed.changes) === 1;
  }

  markCancelled(requestId: string, decidedAt: string): boolean {
    const changed = this.db.prepare(`
      UPDATE sf_companion_capability_grant_requests
         SET state = 'cancelled', decided_at = ?, close_reason = 'OWNER_CANCELLED'
       WHERE id = ? AND owner_id = ? AND state = 'pending'
    `).run(decidedAt, requestId, this.ownerId);
    return Number(changed.changes) === 1;
  }

  markRequestExpired(requestId: string): boolean {
    const changed = this.db.prepare(`
      UPDATE sf_companion_capability_grant_requests
         SET state = 'expired', close_reason = 'REQUEST_EXPIRED'
       WHERE id = ? AND owner_id = ? AND state = 'pending'
    `).run(requestId, this.ownerId);
    return Number(changed.changes) === 1;
  }

  markGrantExpiredUnused(requestId: string): boolean {
    const changed = this.db.prepare(`
      UPDATE sf_companion_capability_grant_requests
         SET state = 'expired', close_reason = 'GRANT_EXPIRED_UNUSED'
       WHERE id = ? AND owner_id = ? AND state = 'allowed'
    `).run(requestId, this.ownerId);
    return Number(changed.changes) === 1;
  }

  markConsumed(requestId: string, consumedAt: string, lastAuditId: string | null): boolean {
    const changed = this.db.prepare(`
      UPDATE sf_companion_capability_grant_requests
         SET state = 'consumed', consumed_at = ?, last_audit_id = ?, close_reason = 'OWNER_GRANT_CONSUMED'
       WHERE id = ? AND owner_id = ? AND state = 'allowed'
    `).run(consumedAt, lastAuditId, requestId, this.ownerId);
    return Number(changed.changes) === 1;
  }

  runInImmediateTx<T>(fn: () => T): T {
    return inImmediateTx(this.db, fn);
  }

  /** Read-only count snapshot used by the §6 reconciliation assertions (all zero when healthy). */
  reconcileCounts(nowIso: string): CompanionCapabilityGrantRequestReconcileCounts {
    const scalar = (sql: string, ...args: unknown[]): number => {
      const row = this.db.prepare(sql).get(...args) as { n?: number } | undefined;
      return Number(row?.n ?? 0);
    };
    const linkViolations = scalar(`
      SELECT COUNT(*) AS n FROM sf_companion_capability_grant_requests r
      LEFT JOIN sf_companion_capability_grants g ON g.id = r.grant_ref
      WHERE (r.state IN ('allowed','consumed') AND (r.grant_ref IS NULL OR g.id IS NULL))
         OR (r.state NOT IN ('allowed','consumed') AND r.grant_ref IS NOT NULL)
    `);
    const fieldViolations = scalar(`
      SELECT COUNT(*) AS n FROM sf_companion_capability_grant_requests r
      JOIN sf_companion_capability_grants g ON g.id = r.grant_ref
      WHERE r.capability_id <> g.capability_id OR r.scope <> g.scope OR r.call_id <> g.call_id
         OR r.agent_id <> g.agent_id OR r.session_id <> g.session_id
         OR r.grant_expires_at <> g.expires_at OR r.decided_at <> g.issued_at
         OR julianday(g.expires_at) > julianday(r.expires_at)
    `);
    const consumptionViolations = scalar(`
      SELECT COUNT(*) AS n FROM sf_companion_capability_grant_requests r
      JOIN sf_companion_capability_grants g ON g.id = r.grant_ref
      WHERE (r.state = 'consumed') <> (g.outcome = 'consumed' AND r.consumed_at = g.consumed_at)
    `);
    const auditViolations = scalar(`
      SELECT COUNT(*) AS n FROM sf_companion_capability_grant_requests r
      LEFT JOIN sf_companion_capability_invocations i ON i.id = r.last_audit_id
      WHERE r.state = 'consumed' AND (
        r.last_audit_id IS NULL OR i.id IS NULL
        OR i.reason_code <> 'OWNER_GRANT' OR i.outcome NOT IN ('executed','error')
      )
    `);
    const ghostGrants = scalar(`
      SELECT COUNT(*) AS n FROM sf_companion_capability_grants g
      WHERE NOT EXISTS (SELECT 1 FROM sf_companion_capability_grant_requests r WHERE r.grant_ref = g.id)
    `);
    const pendingOverdue = scalar(`
      SELECT COUNT(*) AS n FROM sf_companion_capability_grant_requests
      WHERE state = 'pending' AND expires_at <= ?
    `, nowIso);
    const allowedOverdue = scalar(`
      SELECT COUNT(*) AS n FROM sf_companion_capability_grant_requests
      WHERE state = 'allowed' AND grant_expires_at <= ?
    `, nowIso);
    const secretViolations = scalar(`
      SELECT COUNT(*) AS n FROM sf_companion_capability_grant_requests
      WHERE (capability_id || '|' || scope || '|' || call_id || '|' || agent_id || '|' || session_id
             || '|' || coalesce(decided_at,'') || '|' || coalesce(grant_ref,'') || '|' || coalesce(last_audit_id,''))
            LIKE '%grt_%'
    `);
    return Object.freeze({
      linkViolations, fieldViolations, consumptionViolations, auditViolations, ghostGrants,
      pendingOverdue, allowedOverdue, secretViolations,
    });
  }
}
