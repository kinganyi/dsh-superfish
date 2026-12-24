/**
 * Companion capability owner-grant ledger store (control database, migration 0042 / v57).
 *
 * Host-trusted persistence for single-use owner grants. `issue()` mints a random bearer token
 * (`grt_<32 random bytes, base64url>`) and stores only its SHA-256 digest; the plaintext is
 * returned once and cannot be read back from the database or from `peek` / `list` records.
 *
 * `redeem()` is the only consuming path. It runs in one immediate transaction: read the row by
 * token digest, check unconsumed / unexpired / exact bindings, then a conditional UPDATE
 * `... WHERE seq = ? AND consumed_at IS NULL` must change exactly one row. A second redeem (even
 * concurrent, even with the same arguments) gets GRANT_ALREADY_CONSUMED and never a record.
 * A rejected redeem does not consume the grant; a successful redeem is final even if the later
 * handler fails.
 *
 * Safe views never include token_hash: the record is built from a column whitelist.
 */
import { randomBytes } from "node:crypto";
import {
  COMPANION_CAPABILITY_GRANT_LIMITS as LIMITS,
  COMPANION_CAPABILITY_GRANT_MESSAGES as MESSAGES,
  isCompanionCapabilityGrantOutcome,
  isCompanionCapabilityGrantReasonCode,
  type CompanionCapabilityGrantIssued,
  type CompanionCapabilityGrantRecord,
} from "../domain/companion-capability-grant.ts";
import { sha256Hex } from "../domain/hashing.ts";
import { generateUlid, nowIso } from "../domain/ids.ts";
import { errResult, okResult, type DomainResult } from "../domain/types.ts";
import { ensureMigrations } from "./migrator.ts";
import { inImmediateTx, type SqlDatabase } from "./sqlite-engine.ts";
import { registerStoreDatabase } from "./store-database.ts";

type Row = Record<string, unknown>;

export type CompanionCapabilityGrantStoreErrorCode = "GRANT_INVALID" | "GRANT_STORAGE_FAILED";

export class CompanionCapabilityGrantStoreError extends Error {
  readonly code: CompanionCapabilityGrantStoreErrorCode;

  constructor(code: CompanionCapabilityGrantStoreErrorCode, message: string) {
    super(message);
    this.name = "CompanionCapabilityGrantStoreError";
    this.code = code;
  }
}

export interface CompanionCapabilityGrantStoreOptions {
  /** Host-authenticated owner id bound to this ledger handle. */
  readonly ownerId: string;
  /** ISO clock; canonicalised to UTC milliseconds. */
  readonly now?: () => string;
  /** Ledger record id factory; defaults to `cg_<ULID>` and must return a `cg_`-prefixed id. */
  readonly newId?: () => string;
  /** Bearer token factory; defaults to `grt_` + 32 random bytes base64url. */
  readonly newToken?: () => string;
}

export interface IssueCompanionCapabilityGrantInput {
  readonly capabilityId: string;
  readonly scope: string;
  /** Optional; defaults to the store bound owner. If supplied it must equal that owner. */
  readonly ownerId?: string;
  readonly callId?: string | null;
  readonly agentId?: string | null;
  readonly sessionId?: string | null;
  readonly ttlMs?: number;
  readonly now?: string;
}

export interface RedeemCompanionCapabilityGrantInput {
  readonly capabilityId: string;
  readonly scope: string;
  readonly callId?: string | null;
  readonly agentId?: string | null;
  readonly sessionId?: string | null;
  /** Optional expected owner; defaults to the store bound owner. Never a privilege. */
  readonly ownerId?: string;
  readonly now?: string;
}

export interface ListCompanionCapabilityGrantsOptions {
  readonly capabilityId?: string;
  readonly limit?: number;
  readonly offset?: number;
}

const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const UNSAFE_CONTROL_RE = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/u;
const CAPABILITY_ID_RE = /^cp_[A-Za-z0-9_-]{1,125}$/;
const GRANT_ID_RE = /^grt_[A-Za-z0-9_-]{1,124}$/;
const RECORD_ID_RE = /^cg_[A-Za-z0-9_-]{1,125}$/;
const SCOPE_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,127}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const ISSUE_KEYS = new Set([
  "capabilityId", "scope", "ownerId", "callId", "agentId", "sessionId", "ttlMs", "now",
]);
const REDEEM_KEYS = new Set([
  "capabilityId", "scope", "ownerId", "callId", "agentId", "sessionId", "now",
]);
const LIST_KEYS = new Set(["capabilityId", "limit", "offset"]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function invalid(message: string): never {
  throw new CompanionCapabilityGrantStoreError("GRANT_INVALID", message);
}

function parseIso(value: unknown, field: string): { readonly iso: string; readonly ms: number } {
  if (typeof value !== "string") invalid(`${field} must be an ISO timestamp`);
  const text = value;
  if (text.length === 0 || text.length > 64 || text !== text.trim() || !text.isWellFormed()
    || UNSAFE_CONTROL_RE.test(text) || !ISO_TIMESTAMP.test(text)) {
    invalid(`${field} must be an ISO timestamp`);
  }
  const ms = Date.parse(text);
  if (!Number.isFinite(ms)) invalid(`${field} must be an ISO timestamp`);
  let iso: string;
  try {
    iso = new Date(ms).toISOString();
  } catch {
    invalid(`${field} is outside the supported timestamp range`);
  }
  return { iso, ms };
}

function parseNow(raw: unknown, clock: () => string): { readonly iso: string; readonly ms: number } {
  return parseIso(raw === undefined ? clock() : raw, "now");
}

function parseCapabilityId(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > LIMITS.idMaxChars
    || value !== value.trim() || !value.isWellFormed() || UNSAFE_CONTROL_RE.test(value)
    || !CAPABILITY_ID_RE.test(value)) {
    invalid("capabilityId is invalid");
  }
  return value;
}

function parseScope(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > LIMITS.scopeMaxChars
    || value !== value.trim() || !value.isWellFormed() || UNSAFE_CONTROL_RE.test(value)
    || value.includes("*") || value.includes("?") || !SCOPE_TOKEN_RE.test(value)) {
    invalid("scope must be one exact non-wildcard scope token");
  }
  return value;
}

function parseBinding(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || value.length === 0 || value.length > LIMITS.bindingMaxChars
    || value !== value.trim() || !value.isWellFormed() || UNSAFE_CONTROL_RE.test(value)
    || /\s/u.test(value)) {
    invalid(`${field} is invalid`);
  }
  return value;
}

function parseTtlMs(value: unknown): number {
  if (value === undefined) return LIMITS.ttlMsDefault;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1
    || value > LIMITS.ttlMsMax) {
    invalid("ttlMs must be an integer in 1..300000");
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

function asRecord(row: Row): CompanionCapabilityGrantRecord {
  const outcome = String(row.outcome);
  const reasonCode = String(row.reason_code);
  if (!isCompanionCapabilityGrantOutcome(outcome) || !isCompanionCapabilityGrantReasonCode(reasonCode)) {
    throw new CompanionCapabilityGrantStoreError("GRANT_STORAGE_FAILED", "stored capability grant is invalid");
  }
  return Object.freeze({
    seq: Number(row.seq),
    id: String(row.id),
    capabilityId: String(row.capability_id),
    scope: String(row.scope),
    ownerId: String(row.owner_id),
    callId: row.call_id === null || row.call_id === undefined ? null : String(row.call_id),
    agentId: row.agent_id === null || row.agent_id === undefined ? null : String(row.agent_id),
    sessionId: row.session_id === null || row.session_id === undefined ? null : String(row.session_id),
    issuedAt: String(row.issued_at),
    expiresAt: String(row.expires_at),
    consumedAt: row.consumed_at === null || row.consumed_at === undefined ? null : String(row.consumed_at),
    outcome,
    reasonCode,
  });
}

const SAFE_GRANT_COLUMNS = [
  "seq", "id", "capability_id", "scope", "owner_id", "call_id", "agent_id", "session_id",
  "issued_at", "expires_at", "consumed_at", "outcome", "reason_code",
].join(", ");

export class CompanionCapabilityGrantStore {
  private readonly db: SqlDatabase;
  private readonly ownerId: string;
  private readonly now: () => string;
  private readonly newId: () => string;
  private readonly newToken: () => string;

  constructor(db: SqlDatabase, options: CompanionCapabilityGrantStoreOptions) {
    if (!isPlainRecord(options)) invalid("CompanionCapabilityGrantStore options are required");
    if (options.now !== undefined && typeof options.now !== "function") invalid("now must be a function");
    if (options.newId !== undefined && typeof options.newId !== "function") invalid("newId must be a function");
    if (options.newToken !== undefined && typeof options.newToken !== "function") invalid("newToken must be a function");
    if (typeof options.ownerId !== "string" || options.ownerId.length === 0
      || options.ownerId.length > 128 || options.ownerId !== options.ownerId.trim()
      || !options.ownerId.isWellFormed() || /\s/u.test(options.ownerId) || UNSAFE_CONTROL_RE.test(options.ownerId)) {
      invalid("ownerId is invalid");
    }
    this.db = db;
    this.ownerId = options.ownerId;
    this.now = options.now ?? (() => nowIso());
    this.newId = options.newId ?? (() => `cg_${generateUlid()}`);
    this.newToken = options.newToken ?? (() => `grt_${randomBytes(32).toString("base64url")}`);
    ensureMigrations(this.db, "control");
    registerStoreDatabase(this, db);
  }

  /** Bound owner identity (host-internal; never projected into a Gateway DTO). */
  getBinding(): { readonly ownerId: string } {
    return { ownerId: this.ownerId };
  }

  private nextId(): string {
    let id: string;
    try {
      id = this.newId();
    } catch {
      throw new CompanionCapabilityGrantStoreError("GRANT_STORAGE_FAILED", "grant id generation failed");
    }
    if (typeof id !== "string" || !RECORD_ID_RE.test(id) || id.length > LIMITS.idMaxChars) {
      throw new CompanionCapabilityGrantStoreError("GRANT_STORAGE_FAILED", "grant id generation failed");
    }
    return id;
  }

  private nextToken(): string {
    let token: string;
    try {
      token = this.newToken();
    } catch {
      throw new CompanionCapabilityGrantStoreError("GRANT_STORAGE_FAILED", "grant token generation failed");
    }
    if (typeof token !== "string" || !GRANT_ID_RE.test(token) || token.length > LIMITS.idMaxChars) {
      throw new CompanionCapabilityGrantStoreError("GRANT_STORAGE_FAILED", "grant token generation failed");
    }
    return token;
  }

  /**
   * Mint one single-use grant. Returns the only copy of the plaintext `grantId`; the ledger
   * stores its SHA-256 digest only. Validation failures return GRANT_INVALID and write nothing.
   */
  issue(input: IssueCompanionCapabilityGrantInput): DomainResult<CompanionCapabilityGrantIssued> {
    try {
      const v = assertKnownKeys(input, ISSUE_KEYS, "issue input") as Record<string, unknown>;
      const capabilityId = parseCapabilityId(v.capabilityId);
      const scope = parseScope(v.scope);
      const suppliedOwner = v.ownerId === undefined ? this.ownerId : v.ownerId;
      if (typeof suppliedOwner !== "string" || suppliedOwner !== this.ownerId) {
        return errResult("GRANT_BINDING_MISMATCH", MESSAGES.GRANT_BINDING_MISMATCH);
      }
      const callId = parseBinding(v.callId, "callId");
      const agentId = parseBinding(v.agentId, "agentId");
      const sessionId = parseBinding(v.sessionId, "sessionId");
      const ttlMs = parseTtlMs(v.ttlMs);
      const start = parseNow(v.now, this.now);
      const expiresMs = start.ms + ttlMs;
      const expiresAt = new Date(expiresMs).toISOString();
      const id = this.nextId();
      const grantId = this.nextToken();
      const tokenHash = sha256Hex(grantId);
      const inserted = this.db.prepare(`
        INSERT INTO sf_companion_capability_grants(
          id, token_hash, capability_id, scope, owner_id, call_id, agent_id, session_id,
          issued_at, expires_at, consumed_at, outcome, reason_code
        ) VALUES (?,?,?,?,?,?,?,?,?,?,NULL,'issued','OWNER_GRANT_ISSUED')
      `).run(
        id, tokenHash, capabilityId, scope, this.ownerId, callId, agentId, sessionId,
        start.iso, expiresAt,
      );
      if (Number(inserted.changes) !== 1) {
        return errResult("GRANT_STORAGE_FAILED", MESSAGES.GRANT_STORAGE_FAILED);
      }
      return okResult(Object.freeze({
        grantId,
        id,
        issuedAt: start.iso,
        expiresAt,
        ttlMs,
      }));
    } catch (error) {
      if (error instanceof CompanionCapabilityGrantStoreError) {
        return errResult(
          error.code,
          error.code === "GRANT_INVALID" ? MESSAGES.GRANT_INVALID : MESSAGES.GRANT_STORAGE_FAILED,
        );
      }
      const message = error instanceof Error ? error.message : "";
      if (/constraint failed|invalid companion capability grant|immutable|single-use/i.test(message)) {
        return errResult("GRANT_INVALID", MESSAGES.GRANT_INVALID);
      }
      return errResult("GRANT_STORAGE_FAILED", MESSAGES.GRANT_STORAGE_FAILED);
    }
  }

  /**
   * Atomically redeem one grant. Checks unconsumed -> expiry -> exact binding, then a single
   * conditional UPDATE wins at most once. Any failure returns a typed fixed code and consumes
   * nothing; a success is immutable and is never undone (a later handler failure does not revive).
   */
  redeem(
    grantId: string,
    input: RedeemCompanionCapabilityGrantInput,
  ): DomainResult<CompanionCapabilityGrantRecord> {
    let tokenHash: string;
    let capabilityId: string;
    let scope: string;
    let callId: string | null;
    let agentId: string | null;
    let sessionId: string | null;
    let expectedOwner: string;
    let now: { readonly iso: string; readonly ms: number };
    try {
      if (typeof grantId !== "string" || grantId.length > LIMITS.idMaxChars || !grantId.isWellFormed()
        || UNSAFE_CONTROL_RE.test(grantId) || !GRANT_ID_RE.test(grantId)) {
        invalid("grantId is invalid");
      }
      const v = assertKnownKeys(input, REDEEM_KEYS, "redeem input") as Record<string, unknown>;
      capabilityId = parseCapabilityId(v.capabilityId);
      scope = parseScope(v.scope);
      callId = parseBinding(v.callId, "callId");
      agentId = parseBinding(v.agentId, "agentId");
      sessionId = parseBinding(v.sessionId, "sessionId");
      expectedOwner = v.ownerId === undefined ? this.ownerId : String(v.ownerId);
      if (typeof v.ownerId !== "undefined" && typeof v.ownerId !== "string") invalid("ownerId is invalid");
      now = parseNow(v.now, this.now);
      tokenHash = sha256Hex(grantId);
    } catch (error) {
      if (error instanceof CompanionCapabilityGrantStoreError) {
        return errResult(error.code, MESSAGES.GRANT_INVALID);
      }
      return errResult("GRANT_INVALID", MESSAGES.GRANT_INVALID);
    }

    try {
      return inImmediateTx(this.db, (): DomainResult<CompanionCapabilityGrantRecord> => {
        const raw = this.db.prepare(
          "SELECT * FROM sf_companion_capability_grants WHERE token_hash = ?",
        ).get(tokenHash);
        if (!raw) return errResult("GRANT_NOT_FOUND", MESSAGES.GRANT_NOT_FOUND);
        const record = asRecord(raw);
        if (record.consumedAt !== null || record.outcome === "consumed") {
          return errResult("GRANT_ALREADY_CONSUMED", MESSAGES.GRANT_ALREADY_CONSUMED);
        }
        // P0-06 legacy open-grant cutover closure: cleanupLegacyOpenGrants() writes one deny
        // audit row (action P0_CUTOVER_LEGACY_OPEN_GRANT, target_id = this grant id). That row
        // is the closure record: a grant it names can never be redeemed again. Checked in the
        // same immediate transaction, before the single-use UPDATE.
        const cutoverClosed = this.db.prepare(
          "SELECT 1 AS closed FROM sf_audit WHERE action = 'P0_CUTOVER_LEGACY_OPEN_GRANT' AND target_id = ? LIMIT 1",
        ).get(record.id);
        if (cutoverClosed) {
          return errResult("GRANT_CUTOVER_CLOSED", "该能力授权凭证已在安全切换时关闭。");
        }
        if (now.ms >= Date.parse(record.expiresAt)) {
          return errResult("GRANT_EXPIRED", MESSAGES.GRANT_EXPIRED);
        }
        const mismatch = record.ownerId !== expectedOwner
          || record.ownerId !== this.ownerId
          || record.capabilityId !== capabilityId
          || record.scope !== scope
          || (record.callId !== null && record.callId !== callId)
          || (record.agentId !== null && record.agentId !== agentId)
          || (record.sessionId !== null && record.sessionId !== sessionId);
        if (mismatch) return errResult("GRANT_BINDING_MISMATCH", MESSAGES.GRANT_BINDING_MISMATCH);

        // Atomic single-use gate: only one caller can observe changes=1 for this row.
        const changed = this.db.prepare(`
          UPDATE sf_companion_capability_grants
             SET consumed_at = ?, outcome = 'consumed', reason_code = 'OWNER_GRANT_CONSUMED'
           WHERE seq = ? AND consumed_at IS NULL
        `).run(now.iso, record.seq);
        if (Number(changed.changes) !== 1) {
          return errResult("GRANT_ALREADY_CONSUMED", MESSAGES.GRANT_ALREADY_CONSUMED);
        }
        const updated = this.db.prepare(
          `SELECT ${SAFE_GRANT_COLUMNS} FROM sf_companion_capability_grants WHERE seq = ?`,
        ).get(record.seq);
        if (!updated) return errResult("GRANT_STORAGE_FAILED", MESSAGES.GRANT_STORAGE_FAILED);
        return okResult(asRecord(updated));
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      if (/constraint failed|invalid companion capability grant|immutable|single-use/i.test(message)) {
        return errResult("GRANT_INVALID", MESSAGES.GRANT_INVALID);
      }
      return errResult("GRANT_STORAGE_FAILED", MESSAGES.GRANT_STORAGE_FAILED);
    }
  }

  /** Safe read by non-secret ledger record id: never includes token or token hash. */
  peek(id: string): CompanionCapabilityGrantRecord | null {
    if (typeof id !== "string" || !RECORD_ID_RE.test(id) || id.length > LIMITS.idMaxChars) return null;
    const raw = this.db.prepare(
      `SELECT ${SAFE_GRANT_COLUMNS} FROM sf_companion_capability_grants WHERE id = ? AND owner_id = ?`,
    ).get(id, this.ownerId);
    return raw ? asRecord(raw) : null;
  }

  /** Alias for peek(). */
  getGrant(id: string): CompanionCapabilityGrantRecord | null {
    return this.peek(id);
  }

  /** Safe newest-first listing; the SELECT column whitelist excludes token_hash. */
  listGrants(options: ListCompanionCapabilityGrantsOptions = {}): CompanionCapabilityGrantRecord[] {
    const v = assertKnownKeys(options, LIST_KEYS, "list options") as Record<string, unknown>;
    const limit = v.limit === undefined ? 100 : v.limit;
    const offset = v.offset === undefined ? 0 : v.offset;
    if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1
      || typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) {
      invalid("pagination options are invalid");
    }
    const where = ["owner_id = ?"];
    const params: unknown[] = [this.ownerId];
    if (v.capabilityId !== undefined) {
      params.push(parseCapabilityId(v.capabilityId));
      where.push("capability_id = ?");
    }
    const capped = Math.min(limit, LIMITS.maxPageSize);
    return this.db.prepare(
      `SELECT ${SAFE_GRANT_COLUMNS} FROM sf_companion_capability_grants
        WHERE ${where.join(" AND ")} ORDER BY seq DESC LIMIT ? OFFSET ?`,
    ).all(...params, capped, offset).map(asRecord);
  }

  /** Alias for listGrants(). */
  list(options: ListCompanionCapabilityGrantsOptions = {}): CompanionCapabilityGrantRecord[] {
    return this.listGrants(options);
  }
}
