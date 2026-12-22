/**
 * Companion model call audit store (control database, migration 0041 / v56).
 *
 * Append-only side ledger for the auxiliary Companion model calls that have no attempt:
 * thread summary (manual/auto), summary candidate extraction and self-suggestion extraction.
 * Rows contain ids, fixed enums, timestamps and nullable token counters only — there is no
 * prompt, text, reasoning, error message, stack or path column. The store is bound to one
 * owner at construction (all reads are owner-scoped) and exposes no delete API: the only
 * deletion is the internal per-owner retention cap applied inside record().
 */
import {
  COMPANION_MODEL_CALL_AUDIT_ID_PREFIX,
  COMPANION_MODEL_CALL_AUDIT_MAX_ROWS_PER_OWNER,
  COMPANION_MODEL_CALL_ERROR_CODES,
  COMPANION_MODEL_CALL_FINISH_KINDS,
  COMPANION_MODEL_CALL_OUTCOMES,
  COMPANION_MODEL_CALL_SOURCE_KINDS,
  type CompanionModelCallAuditEntry,
  type CompanionModelCallAuditFilter,
  type CompanionModelCallAuditRecord,
  type CompanionModelCallErrorCode,
  type CompanionModelCallFinishKind,
  type CompanionModelCallOutcome,
  type CompanionModelCallSourceKind,
} from "../domain/companion-model-call-audit.ts";
import { generateUlid, nowIso } from "../domain/ids.ts";
import { errResult, okResult, type DomainResult } from "../domain/types.ts";
import { ensureMigrations } from "./migrator.ts";
import { inImmediateTx, type SqlDatabase } from "./sqlite-engine.ts";
import { registerStoreDatabase } from "./store-database.ts";

export interface CompanionModelCallAuditStoreOptions {
  /** Host-bound owner id; every read and write is scoped to this value (never a request field). */
  readonly ownerId: string;
  /** ISO UTC timestamp source for recorded_at; injectable for deterministic tests. */
  readonly now?: () => string;
  /** Call id factory; defaults to `mca_<ULID>`. */
  readonly newId?: () => string;
}

export interface CompanionModelCallAuditListOptions extends CompanionModelCallAuditFilter {
  readonly limit?: number;
}

export class CompanionModelCallAuditError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "CompanionModelCallAuditError";
  }
}

const ENTRY_KEYS = new Set([
  "sourceKind", "sourceId", "threadId", "provider", "model", "startedAt", "finishedAt",
  "outcome", "finishKind", "errorCode", "inputTokens", "outputTokens", "cacheReadTokens",
  "cacheWriteTokens", "reasoningTokens", "durationMs", "jobId",
]);
const SOURCE_KINDS = new Set<string>(COMPANION_MODEL_CALL_SOURCE_KINDS);
const OUTCOMES = new Set<string>(COMPANION_MODEL_CALL_OUTCOMES);
const FINISH_KINDS = new Set<string>(COMPANION_MODEL_CALL_FINISH_KINDS);
const ERROR_CODES = new Set<string>(COMPANION_MODEL_CALL_ERROR_CODES);
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function invalid(message: string): never {
  throw new CompanionModelCallAuditError("COMPANION_MODEL_CALL_AUDIT_INVALID", message);
}

function canonicalId(value: unknown, field: string): string {
  if (
    typeof value !== "string"
    || value.length < 1
    || value.length > 128
    || value !== value.trim()
    || value.includes("\u0000")
  ) {
    invalid(`invalid ${field}`);
  }
  return value;
}

function canonicalTimestamp(value: unknown, field: string): string {
  if (typeof value !== "string" || !ISO_UTC.test(value) || new Date(Date.parse(value)).toISOString() !== value) {
    invalid(`invalid ${field}`);
  }
  return value;
}

function optionalNumber(value: unknown, field: string): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) invalid(`invalid ${field}`);
  return value;
}

function optionalString(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null;
  return canonicalId(value, field);
}

interface NormalizedEntry {
  readonly sourceKind: CompanionModelCallSourceKind;
  readonly sourceId: string | null;
  readonly threadId: string;
  readonly provider: string;
  readonly model: string;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly outcome: CompanionModelCallOutcome;
  readonly finishKind: CompanionModelCallFinishKind | null;
  readonly errorCode: CompanionModelCallErrorCode | null;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly cacheReadTokens: number | null;
  readonly cacheWriteTokens: number | null;
  readonly reasoningTokens: number | null;
  readonly durationMs: number | null;
  readonly jobId: string | null;
}

function normalizeEntry(entry: unknown): NormalizedEntry {
  if (!isPlainRecord(entry)) invalid("audit entry must be a plain object");
  for (const key of Object.keys(entry)) {
    if (!ENTRY_KEYS.has(key)) invalid(`unknown audit field ${key}`);
  }
  const sourceKind = entry.sourceKind;
  if (typeof sourceKind !== "string" || !SOURCE_KINDS.has(sourceKind)) invalid("invalid sourceKind");
  const threadId = canonicalId(entry.threadId, "threadId");
  const provider = entry.provider;
  if (typeof provider !== "string" || provider.length < 1 || provider.length > 512 || provider !== provider.trim()) {
    invalid("invalid provider");
  }
  const model = entry.model;
  if (typeof model !== "string" || model.length < 1 || model.length > 512 || model !== model.trim()) {
    invalid("invalid model");
  }
  const startedAt = canonicalTimestamp(entry.startedAt, "startedAt");
  const finishedAt = canonicalTimestamp(entry.finishedAt, "finishedAt");
  if (Date.parse(finishedAt) < Date.parse(startedAt)) invalid("finishedAt before startedAt");
  const outcome = entry.outcome;
  if (typeof outcome !== "string" || !OUTCOMES.has(outcome)) invalid("invalid outcome");
  const finishKind = entry.finishKind ?? null;
  if (finishKind !== null && (typeof finishKind !== "string" || !FINISH_KINDS.has(finishKind))) {
    invalid("invalid finishKind");
  }
  const errorCode = entry.errorCode ?? null;
  if (errorCode !== null && (typeof errorCode !== "string" || !ERROR_CODES.has(errorCode))) {
    invalid("invalid errorCode");
  }
  if (outcome === "ok" && errorCode !== null) invalid("ok outcome requires a null errorCode");
  if (outcome !== "ok" && errorCode === null) invalid("non-ok outcome requires an errorCode");
  return {
    sourceKind: sourceKind as CompanionModelCallSourceKind,
    sourceId: optionalString(entry.sourceId, "sourceId"),
    threadId,
    provider,
    model,
    startedAt,
    finishedAt,
    outcome: outcome as CompanionModelCallOutcome,
    finishKind: finishKind as CompanionModelCallFinishKind | null,
    errorCode: errorCode as CompanionModelCallErrorCode | null,
    inputTokens: optionalNumber(entry.inputTokens, "inputTokens"),
    outputTokens: optionalNumber(entry.outputTokens, "outputTokens"),
    cacheReadTokens: optionalNumber(entry.cacheReadTokens, "cacheReadTokens"),
    cacheWriteTokens: optionalNumber(entry.cacheWriteTokens, "cacheWriteTokens"),
    reasoningTokens: optionalNumber(entry.reasoningTokens, "reasoningTokens"),
    durationMs: optionalNumber(entry.durationMs, "durationMs"),
    jobId: optionalString(entry.jobId, "jobId"),
  };
}

function nullableNumber(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value);
}

function asRecord(row: Record<string, unknown>): CompanionModelCallAuditRecord {
  return {
    seq: Number(row.seq),
    callId: String(row.call_id),
    sourceKind: String(row.source_kind) as CompanionModelCallSourceKind,
    sourceId: row.source_id === null || row.source_id === undefined ? null : String(row.source_id),
    threadId: String(row.thread_id),
    provider: String(row.provider),
    model: String(row.model),
    startedAt: String(row.started_at),
    finishedAt: String(row.finished_at),
    outcome: String(row.outcome) as CompanionModelCallOutcome,
    finishKind: row.finish_kind === null || row.finish_kind === undefined
      ? null
      : String(row.finish_kind) as CompanionModelCallFinishKind,
    errorCode: row.error_code === null || row.error_code === undefined
      ? null
      : String(row.error_code) as CompanionModelCallErrorCode,
    inputTokens: nullableNumber(row.input_tokens),
    outputTokens: nullableNumber(row.output_tokens),
    cacheReadTokens: nullableNumber(row.cache_read_tokens),
    cacheWriteTokens: nullableNumber(row.cache_write_tokens),
    reasoningTokens: nullableNumber(row.reasoning_tokens),
    durationMs: nullableNumber(row.duration_ms),
    jobId: row.job_id === null || row.job_id === undefined ? null : String(row.job_id),
    recordedAt: String(row.recorded_at),
  };
}

function filterSql(ownerId: string, filter: CompanionModelCallAuditFilter): { readonly where: string; readonly params: unknown[] } {
  const parts = ["owner_id = ?"];
  const params: unknown[] = [ownerId];
  if (filter.sourceKind !== undefined) {
    parts.push("source_kind = ?");
    params.push(filter.sourceKind);
  }
  if (filter.threadId !== undefined) {
    parts.push("thread_id = ?");
    params.push(filter.threadId);
  }
  if (filter.outcome !== undefined) {
    parts.push("outcome = ?");
    params.push(filter.outcome);
  }
  return { where: parts.join(" AND "), params };
}

export class CompanionModelCallAuditStore {
  private readonly db: SqlDatabase;
  private readonly ownerId: string;
  private readonly now: () => string;
  private readonly newId: () => string;

  constructor(db: SqlDatabase, options: CompanionModelCallAuditStoreOptions) {
    if (!isPlainRecord(options)) throw new CompanionModelCallAuditError("COMPANION_MODEL_CALL_AUDIT_INVALID", "options invalid");
    const opts = options as CompanionModelCallAuditStoreOptions;
    this.db = db;
    this.ownerId = canonicalId(opts.ownerId, "ownerId");
    this.now = opts.now ?? (() => nowIso());
    this.newId = opts.newId ?? (() => `${COMPANION_MODEL_CALL_AUDIT_ID_PREFIX}${generateUlid()}`);
    ensureMigrations(this.db, "control");
    registerStoreDatabase(this, db);
  }

  /**
   * Append ONE model call audit row and apply the per-owner retention cap in the same
   * transaction. Never throws: validation failures and storage errors return DomainResult err.
   * Returns the generated call id — the value callers may store as the summary model_run_id.
   */
  record(entry: CompanionModelCallAuditEntry): DomainResult<{ readonly callId: string; readonly seq: number }> {
    try {
      const e = normalizeEntry(entry);
      const callId = this.newId();
      canonicalId(callId, "callId");
      const recordedAt = canonicalTimestamp(this.now(), "recordedAt");
      const seq = inImmediateTx(this.db, () => {
        const inserted = this.db.prepare(`
          INSERT INTO sf_companion_model_call_audit(
            call_id, owner_id, source_kind, source_id, thread_id, provider, model,
            started_at, finished_at, outcome, finish_kind, error_code,
            input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens,
            duration_ms, job_id, recorded_at
          ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        `).run(
          callId, this.ownerId, e.sourceKind, e.sourceId, e.threadId, e.provider, e.model,
          e.startedAt, e.finishedAt, e.outcome, e.finishKind, e.errorCode,
          e.inputTokens, e.outputTokens, e.cacheReadTokens, e.cacheWriteTokens, e.reasoningTokens,
          e.durationMs, e.jobId, recordedAt,
        );
        const total = Number((this.db.prepare(
          "SELECT COUNT(*) AS n FROM sf_companion_model_call_audit WHERE owner_id = ?",
        ).get(this.ownerId) as { n: number }).n);
        const excess = total - COMPANION_MODEL_CALL_AUDIT_MAX_ROWS_PER_OWNER;
        if (excess > 0) {
          // The only deletion path in this module: drop the oldest excess rows for THIS owner.
          this.db.prepare(`
            DELETE FROM sf_companion_model_call_audit
             WHERE owner_id = ? AND seq IN (
               SELECT seq FROM sf_companion_model_call_audit
                WHERE owner_id = ? ORDER BY seq ASC LIMIT ?
             )
          `).run(this.ownerId, this.ownerId, excess);
        }
        return Number(inserted.lastInsertRowid);
      });
      return okResult({ callId, seq });
    } catch (error) {
      if (error instanceof CompanionModelCallAuditError) return errResult(error.code, error.message);
      return errResult("COMPANION_MODEL_CALL_AUDIT_FAILED", "companion model call audit write failed");
    }
  }

  /** Newest-first, owner-scoped bounded read. */
  list(options: CompanionModelCallAuditListOptions = {}): CompanionModelCallAuditRecord[] {
    const filter = options ?? {};
    const raw = Number(filter.limit);
    const limit = Number.isFinite(raw) && raw >= 1 ? Math.min(Math.floor(raw), 200) : 50;
    const { where, params } = filterSql(this.ownerId, filter);
    return this.db.prepare(
      `SELECT * FROM sf_companion_model_call_audit WHERE ${where} ORDER BY started_at DESC, seq DESC LIMIT ?`,
    ).all(...params, limit).map(asRecord);
  }

  /** Owner-scoped count; honours the same optional filters as list(). */
  count(filter: CompanionModelCallAuditFilter = {}): number {
    const { where, params } = filterSql(this.ownerId, filter ?? {});
    const row = this.db.prepare(
      `SELECT COUNT(*) AS n FROM sf_companion_model_call_audit WHERE ${where}`,
    ).get(...params);
    return Number(row?.n ?? 0);
  }

  getByCallId(callId: string): CompanionModelCallAuditRecord | null {
    if (typeof callId !== "string" || callId.length === 0) return null;
    const row = this.db.prepare(
      "SELECT * FROM sf_companion_model_call_audit WHERE owner_id = ? AND call_id = ?",
    ).get(this.ownerId, callId);
    return row ? asRecord(row) : null;
  }
}
