/**
 * Companion capability invocation audit store (control database, migration 0032 / v47).
 *
 * Append-only, host-trusted. This store writes audit events only; it never invokes a capability,
 * never returns output bodies and never stores raw arguments, scope, tokens or error text.
 * The bound owner comes from the singleton capability owner binding created by the registry store.
 */
import {
  COMPANION_CAPABILITY_INVOCATION_LIMITS as LIMITS,
  isCompanionCapabilityInvocationOutcome,
  isCompanionCapabilityInvocationReasonCode,
  type AppendCompanionCapabilityInvocationInput,
  type CompanionCapabilityInvocationOutcome,
  type CompanionCapabilityInvocationReasonCode,
  type CompanionCapabilityInvocationRecord,
} from "../domain/companion-capability-invocation.ts";
import { errResult, okResult, type DomainResult } from "../domain/types.ts";
import { generateUlid, nowIso } from "../domain/ids.ts";
import { ensureMigrations } from "./migrator.ts";
import { inImmediateTx, type SqlDatabase } from "./sqlite-engine.ts";
import { registerStoreDatabase } from "./store-database.ts";

type Row = Record<string, unknown>;

export type CompanionCapabilityInvocationStoreErrorCode =
  | "INVOCATION_INVALID"
  | "INVOCATION_CONFLICT"
  | "INVOCATION_STORAGE_FAILED";

export class CompanionCapabilityInvocationStoreError extends Error {
  readonly code: CompanionCapabilityInvocationStoreErrorCode;

  constructor(code: CompanionCapabilityInvocationStoreErrorCode, message: string) {
    super(message);
    this.name = "CompanionCapabilityInvocationStoreError";
    this.code = code;
  }
}

export interface CompanionCapabilityInvocationStoreOptions {
  /** Host-authenticated owner id; must equal the registry store's singleton binding. */
  readonly ownerId: string;
  /** ISO clock; canonicalised to UTC milliseconds. */
  readonly now?: () => string;
  /** Invocation id factory; defaults to `ci_<ULID>` and must return a `ci_`-prefixed id. */
  readonly newId?: () => string;
}

export interface ListCompanionCapabilityInvocationsOptions {
  readonly capabilityId?: string;
  readonly outcome?: CompanionCapabilityInvocationOutcome;
  readonly limit?: number;
  readonly offset?: number;
}

const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const ID_RE = /^ci_[A-Za-z0-9_-]{1,125}$/;
const CAPABILITY_ID_RE = /^cp_[A-Za-z0-9_-]{1,125}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const UNSAFE_CONTROL_RE = /[\u0000-\u001F\u007F-\u009F]/u;
const APPEND_KEYS = new Set([
  "attemptId", "capabilityId", "configVersion", "outcome", "reasonCode", "startedAt",
  "endedAt", "durationMs", "argsDigest", "resultDigest", "resultBytes",
]);
const LIST_KEYS = new Set(["capabilityId", "outcome", "limit", "offset"]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function invalid(message: string): never {
  throw new CompanionCapabilityInvocationStoreError("INVOCATION_INVALID", message);
}

function parseIso(value: unknown, field: string): { readonly iso: string; readonly ms: number } {
  if (typeof value !== "string") invalid(`${field} must be an ISO timestamp`);
  const text = value.trim();
  if (text.length === 0 || text.length > 64 || text !== value || !text.isWellFormed()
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

function canonicalId(value: unknown, field: string, pattern: RegExp): string {
  if (typeof value !== "string" || value.length === 0 || value.length > LIMITS.idMaxChars
    || value !== value.trim() || !value.isWellFormed() || /\s/u.test(value) || UNSAFE_CONTROL_RE.test(value)
    || !pattern.test(value)) {
    invalid(`${field} is invalid`);
  }
  return value;
}

function parseIsoIfPresent(raw: unknown, field: string): { readonly iso: string; readonly ms: number } | null {
  if (raw === undefined || raw === null) return null;
  return parseIso(raw, field);
}

function asRecord(row: Row): CompanionCapabilityInvocationRecord {
  const outcome = String(row.outcome);
  const reasonCode = String(row.reason_code);
  if (!isCompanionCapabilityInvocationOutcome(outcome)
    || !isCompanionCapabilityInvocationReasonCode(reasonCode)) {
    throw new CompanionCapabilityInvocationStoreError("INVOCATION_STORAGE_FAILED", "stored invocation audit is invalid");
  }
  return Object.freeze({
    seq: Number(row.seq),
    id: String(row.id),
    attemptId: String(row.attempt_id),
    capabilityId: String(row.capability_id),
    configVersion: Number(row.config_version),
    outcome,
    reasonCode,
    startedAt: String(row.started_at),
    endedAt: row.ended_at === null || row.ended_at === undefined ? null : String(row.ended_at),
    durationMs: row.duration_ms === null || row.duration_ms === undefined ? null : Number(row.duration_ms),
    argsDigest: String(row.args_digest),
    resultDigest: row.result_digest === null || row.result_digest === undefined ? null : String(row.result_digest),
    resultBytes: row.result_bytes === null || row.result_bytes === undefined ? null : Number(row.result_bytes),
  });
}

export class CompanionCapabilityInvocationStore {
  private readonly db: SqlDatabase;
  private readonly ownerId: string;
  private readonly now: () => string;
  private readonly newId: () => string;

  constructor(db: SqlDatabase, options: CompanionCapabilityInvocationStoreOptions) {
    if (!isPlainRecord(options)) invalid("CompanionCapabilityInvocationStore options are required");
    if (options.now !== undefined && typeof options.now !== "function") invalid("now must be a function");
    if (options.newId !== undefined && typeof options.newId !== "function") invalid("newId must be a function");
    if (typeof options.ownerId !== "string" || options.ownerId.length === 0
      || options.ownerId.length > 128 || options.ownerId !== options.ownerId.trim()
      || !options.ownerId.isWellFormed() || /\s/u.test(options.ownerId) || UNSAFE_CONTROL_RE.test(options.ownerId)) {
      invalid("ownerId is invalid");
    }
    this.db = db;
    this.ownerId = options.ownerId;
    this.now = options.now ?? (() => nowIso());
    this.newId = options.newId ?? (() => `ci_${generateUlid()}`);
    ensureMigrations(this.db, "control");
    const binding = this.db.prepare(
      "SELECT owner_id FROM sf_companion_capability_owner_binding WHERE singleton=1",
    ).get();
    if (!binding) {
      throw new CompanionCapabilityInvocationStoreError(
        "INVOCATION_STORAGE_FAILED",
        "capability owner binding is missing; open the registry store first",
      );
    }
    if (String(binding.owner_id) !== this.ownerId) {
      throw new CompanionCapabilityInvocationStoreError(
        "INVOCATION_CONFLICT",
        "invocation store owner does not match the capability owner binding",
      );
    }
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
      throw new CompanionCapabilityInvocationStoreError("INVOCATION_STORAGE_FAILED", "invocation id generation failed");
    }
    if (typeof id !== "string" || !ID_RE.test(id) || id.length > LIMITS.idMaxChars) {
      throw new CompanionCapabilityInvocationStoreError("INVOCATION_STORAGE_FAILED", "invocation id generation failed");
    }
    return id;
  }

  private normalize(input: unknown): {
    readonly id: string;
    readonly attemptId: string;
    readonly capabilityId: string;
    readonly configVersion: number;
    readonly outcome: CompanionCapabilityInvocationOutcome;
    readonly reasonCode: CompanionCapabilityInvocationReasonCode;
    readonly startedAt: string;
    readonly endedAt: string | null;
    readonly durationMs: number | null;
    readonly argsDigest: string;
    readonly resultDigest: string | null;
    readonly resultBytes: number | null;
  } {
    if (!isPlainRecord(input)) invalid("append input must be a plain object");
    for (const key of Object.keys(input)) {
      if (!APPEND_KEYS.has(key)) invalid("append input contains an unknown field");
    }
    const capabilityId = canonicalId(input.capabilityId, "capabilityId", CAPABILITY_ID_RE);
    const configVersion = input.configVersion;
    if (typeof configVersion !== "number" || !Number.isSafeInteger(configVersion) || configVersion < 0) {
      invalid("configVersion must be a non-negative integer");
    }
    if (!isCompanionCapabilityInvocationOutcome(input.outcome)) invalid("outcome is not whitelisted");
    const outcome = input.outcome;
    if (!isCompanionCapabilityInvocationReasonCode(input.reasonCode)) invalid("reasonCode is not whitelisted");
    const reasonCode = input.reasonCode;
    const started = parseIso(input.startedAt, "startedAt");
    if (typeof input.argsDigest !== "string" || !HEX64_RE.test(input.argsDigest)) {
      invalid("argsDigest must be a lowercase SHA-256 hex digest");
    }
    const argsDigest = input.argsDigest;

    const terminal = outcome !== "started";
    const ended = parseIsoIfPresent(input.endedAt, "endedAt");
    let durationMs: number | null = null;
    if (terminal) {
      if (!ended) invalid("endedAt is required for a terminal audit event");
      if (ended.ms < started.ms) invalid("endedAt cannot precede startedAt");
      const rawDuration = input.durationMs;
      if (typeof rawDuration !== "number" || !Number.isSafeInteger(rawDuration)
        || rawDuration < 0 || rawDuration > LIMITS.maxDurationMs) {
        invalid("durationMs must be a bounded non-negative integer for a terminal event");
      }
      durationMs = rawDuration;
    } else {
      if (input.endedAt !== undefined && input.endedAt !== null) invalid("started event cannot carry endedAt");
      if (input.durationMs !== undefined && input.durationMs !== null) invalid("started event cannot carry durationMs");
    }

    let resultDigest: string | null = null;
    let resultBytes: number | null = null;
    if (outcome === "executed") {
      if (typeof input.resultDigest !== "string" || !HEX64_RE.test(input.resultDigest)) {
        invalid("executed event requires a lowercase SHA-256 resultDigest");
      }
      if (typeof input.resultBytes !== "number" || !Number.isSafeInteger(input.resultBytes)
        || input.resultBytes < 0 || input.resultBytes > LIMITS.maxOutputBytes) {
        invalid("executed event requires bounded resultBytes");
      }
      resultDigest = input.resultDigest;
      resultBytes = input.resultBytes;
    } else if ((input.resultDigest !== undefined && input.resultDigest !== null)
      || (input.resultBytes !== undefined && input.resultBytes !== null)) {
      invalid("only an executed event may carry result digest or result bytes");
    }

    let id: string;
    let attemptId: string;
    const rawAttemptId = input.attemptId;
    if (outcome === "started") {
      if (rawAttemptId !== undefined) invalid("started event attemptId is store-derived");
      attemptId = this.nextId();
      id = attemptId;
    } else if (outcome === "executed" || outcome === "error") {
      attemptId = canonicalId(rawAttemptId, "attemptId", ID_RE);
      id = this.nextId();
      if (id === attemptId) invalid("terminal invocation id must differ from its attemptId");
    } else {
      if (rawAttemptId !== undefined) invalid("single-row decision attemptId is store-derived");
      attemptId = this.nextId();
      id = attemptId;
    }

    return {
      id,
      attemptId,
      capabilityId,
      configVersion,
      outcome,
      reasonCode,
      startedAt: started.iso,
      endedAt: ended ? ended.iso : null,
      durationMs,
      argsDigest,
      resultDigest,
      resultBytes,
    };
  }

  /**
   * Append one audit event. Returns DomainResult; validation/constraint failures write nothing.
   * The first event of an attempt is `started`; terminal events either reference that attempt
   * (`executed`, `error`) or are standalone (`denied`, `approval_required`, `budget_exceeded`).
   */
  append(input: AppendCompanionCapabilityInvocationInput): DomainResult<CompanionCapabilityInvocationRecord> {
    let v: ReturnType<CompanionCapabilityInvocationStore["normalize"]>;
    try {
      v = this.normalize(input);
    } catch (error) {
      if (error instanceof CompanionCapabilityInvocationStoreError) {
        return errResult(error.code, error.message);
      }
      return errResult("INVOCATION_INVALID", "invocation audit input is invalid");
    }
    try {
      const record = inImmediateTx(this.db, () => {
        this.db.prepare(`
          INSERT INTO sf_companion_capability_invocations(
            id, attempt_id, capability_id, owner_id, config_version, outcome, reason_code,
            started_at, ended_at, duration_ms, args_digest, result_digest, result_bytes
          ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
        `).run(
          v.id, v.attemptId, v.capabilityId, this.ownerId, v.configVersion, v.outcome, v.reasonCode,
          v.startedAt, v.endedAt, v.durationMs, v.argsDigest, v.resultDigest, v.resultBytes,
        );
        const row = this.db.prepare("SELECT * FROM sf_companion_capability_invocations WHERE id=?").get(v.id);
        if (!row) throw new CompanionCapabilityInvocationStoreError("INVOCATION_STORAGE_FAILED", "audit row unreadable after insert");
        return asRecord(row);
      });
      return okResult(record);
    } catch (error) {
      if (error instanceof CompanionCapabilityInvocationStoreError) {
        return errResult(error.code, error.message);
      }
      const message = error instanceof Error ? error.message : "";
      if (/constraint failed|invalid companion capability|append-only|immutable/i.test(message)) {
        return errResult("INVOCATION_INVALID", "invocation audit was rejected by storage guards");
      }
      return errResult("INVOCATION_STORAGE_FAILED", "invocation audit could not be written");
    }
  }

  /** Count successful executions whose invocation started within (windowStart, now]. */
  countExecutedInWindow(capabilityId: string, windowStart: string, now: string): number {
    const id = canonicalId(capabilityId, "capabilityId", CAPABILITY_ID_RE);
    const start = parseIso(windowStart, "windowStart").iso;
    const end = parseIso(now, "now").iso;
    const row = this.db.prepare(`
      SELECT COUNT(*) AS n FROM sf_companion_capability_invocations
       WHERE capability_id = ? AND outcome = 'executed' AND started_at > ? AND started_at <= ?
    `).get(id, start, end);
    return Number(row?.n ?? 0);
  }

  /** Read-only audit listing, newest first. Returns hashes/metadata only, never output or args. */
  listInvocations(options: ListCompanionCapabilityInvocationsOptions = {}): CompanionCapabilityInvocationRecord[] {
    if (!isPlainRecord(options)) invalid("list options must be a plain object");
    for (const key of Object.keys(options)) {
      if (!LIST_KEYS.has(key)) invalid("list options contain an unknown field");
    }
    const limit = options.limit === undefined ? 100 : options.limit;
    const offset = options.offset === undefined ? 0 : options.offset;
    if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1
      || typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) {
      invalid("pagination options are invalid");
    }
    const capped = Math.min(limit, LIMITS.maxPageSize);
    if (options.capabilityId !== undefined) canonicalId(options.capabilityId, "capabilityId", CAPABILITY_ID_RE);
    if (options.outcome !== undefined && !isCompanionCapabilityInvocationOutcome(options.outcome)) {
      invalid("outcome filter is not whitelisted");
    }
    const where: string[] = [];
    const params: unknown[] = [];
    if (options.capabilityId !== undefined) {
      where.push("capability_id = ?");
      params.push(options.capabilityId);
    }
    if (options.outcome !== undefined) {
      where.push("outcome = ?");
      params.push(options.outcome);
    }
    const clause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    return this.db.prepare(
      `SELECT * FROM sf_companion_capability_invocations ${clause} ORDER BY seq DESC LIMIT ? OFFSET ?`,
    ).all(...params, capped, offset).map(asRecord);
  }
}
