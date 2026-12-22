/**
 * Companion forget audit store (control database, migration 0040 / v55).
 *
 * Append-only ledger for CompanionForgetService attempts. Every row is made of ids, counts and
 * fixed codes only — there is no text, note, error message, stack or path column. The store
 * never reads companion content and has no update/delete API: the schema's triggers reject
 * both. A row survives the record it describes (no foreign key to sf_companion_records).
 */
import type { CompanionRecord } from "../domain/companion.ts";
import { generateUlid, nowIso } from "../domain/ids.ts";
import { errResult, okResult, type DomainResult } from "../domain/types.ts";
import { ensureMigrations } from "./migrator.ts";
import type { SqlDatabase } from "./sqlite-engine.ts";
import { registerStoreDatabase } from "./store-database.ts";

export const COMPANION_FORGET_AUDIT_ID_PREFIX = "cfa_";
export const COMPANION_FORGET_AUDIT_WARNING_CODES = [
  "DEPENDENCY_STORE_NOT_CONFIGURED",
  "FORGET_AUDIT_NOT_RECORDED",
] as const;
export const COMPANION_FORGET_AUDIT_STAGES = [
  "load_record",
  "load_core_memory",
  "load_thread",
  "core_retire",
  "core_reject",
  "message_tombstone",
  "thread_summary_invalidate",
  "self_revision_taint",
  "record_delete",
] as const;

export type CompanionForgetAuditOutcome = "ok" | "partial" | "failed";
export type CompanionForgetAuditStage = (typeof COMPANION_FORGET_AUDIT_STAGES)[number];
export type CompanionForgetAuditWarning = (typeof COMPANION_FORGET_AUDIT_WARNING_CODES)[number];

export interface CompanionForgetAuditThreadRef {
  readonly threadId: string;
  readonly summaryId?: string;
  readonly version?: number;
}

/** The only accepted append input: report ids + counts + fixed codes (never a note). */
export interface CompanionForgetAuditEntry {
  readonly recordId: string;
  readonly recordKind: CompanionRecord["kind"] | null;
  readonly outcome: CompanionForgetAuditOutcome;
  readonly errorCode?: string | null;
  readonly stage?: CompanionForgetAuditStage | null;
  readonly rolledBack: boolean;
  readonly deleted: boolean;
  readonly partial: boolean;
  readonly retiredCoreMemoryIds?: readonly string[];
  readonly rejectedCoreMemoryProposalIds?: readonly string[];
  readonly forgottenMessageIds?: readonly string[];
  readonly taintedSelfRevisionIds?: readonly string[];
  readonly invalidatedThreads?: readonly CompanionForgetAuditThreadRef[];
  readonly invalidatedSummaryCandidateCount?: number;
  readonly invalidatedSelfSuggestionCount?: number;
  readonly warnings?: readonly string[];
}

/** Structural seam accepted by CompanionForgetService (the class below satisfies it). */
export interface CompanionForgetAuditSink {
  append(entry: CompanionForgetAuditEntry): DomainResult<{ readonly auditId: string }>;
}

/** Decoded audit row. Field names mirror CompanionForgetReport, plus seq/auditId/at/outcome. */
export interface CompanionForgetAuditRecord {
  readonly seq: number;
  readonly auditId: string;
  readonly at: string;
  readonly recordId: string;
  readonly recordKind: CompanionRecord["kind"] | null;
  readonly outcome: CompanionForgetAuditOutcome;
  readonly errorCode: string | null;
  readonly stage: string | null;
  readonly rolledBack: boolean;
  readonly deleted: boolean;
  readonly partial: boolean;
  readonly retiredCoreMemoryIds: readonly string[];
  readonly rejectedCoreMemoryProposalIds: readonly string[];
  readonly forgottenMessageIds: readonly string[];
  readonly taintedSelfRevisionIds: readonly string[];
  readonly invalidatedThreads: readonly CompanionForgetAuditThreadRef[];
  readonly invalidatedSummaryCandidateCount: number;
  readonly invalidatedSelfSuggestionCount: number;
  readonly warnings: readonly string[];
}

export interface CompanionForgetAuditStoreOptions {
  readonly now?: () => string;
  readonly newId?: () => string;
}

export class CompanionForgetAuditError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "CompanionForgetAuditError";
  }
}

const ENTRY_KEYS = new Set([
  "recordId", "recordKind", "outcome", "errorCode", "stage", "rolledBack", "deleted", "partial",
  "retiredCoreMemoryIds", "rejectedCoreMemoryProposalIds", "forgottenMessageIds",
  "taintedSelfRevisionIds", "invalidatedThreads", "invalidatedSummaryCandidateCount",
  "invalidatedSelfSuggestionCount", "warnings",
]);
const RECORD_KINDS = new Set(["memory", "commitment", "reflection", "origin"]);
const OUTCOMES = new Set(["ok", "partial", "failed"]);
const WARNING_CODES = new Set<string>(COMPANION_FORGET_AUDIT_WARNING_CODES);
const STAGE_SET = new Set<string>(COMPANION_FORGET_AUDIT_STAGES);
const ERROR_CODE = /^[A-Z0-9_]{1,64}$/;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function invalid(message: string): never {
  throw new CompanionForgetAuditError("COMPANION_FORGET_AUDIT_INVALID", message);
}

function optionalStringArray(value: unknown, field: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 64) invalid(`${field} must be a string array`);
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item.length < 1 || item.length > 128 || item !== item.trim()) {
      invalid(`${field} contains an invalid id`);
    }
    out.push(item);
  }
  return out;
}

function optionalThreadRefs(value: unknown): CompanionForgetAuditThreadRef[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 64) invalid("invalidatedThreads must be an array");
  const out: CompanionForgetAuditThreadRef[] = [];
  for (const raw of value) {
    if (!isPlainRecord(raw)) invalid("invalidatedThreads contains a non-object");
    for (const key of Object.keys(raw)) {
      if (key !== "threadId" && key !== "summaryId" && key !== "version") {
        invalid("invalidatedThreads contains an unknown field");
      }
    }
    const threadId = raw.threadId;
    if (typeof threadId !== "string" || threadId.length < 1 || threadId.length > 128 || threadId !== threadId.trim()) {
      invalid("invalidatedThreads threadId invalid");
    }
    let summaryId: string | undefined;
    let version: number | undefined;
    if (raw.summaryId !== undefined) {
      if (typeof raw.summaryId !== "string" || raw.summaryId.length < 1 || raw.summaryId.length > 128) {
        invalid("invalidatedThreads summaryId invalid");
      }
      summaryId = raw.summaryId;
    }
    if (raw.version !== undefined) {
      if (typeof raw.version !== "number" || !Number.isSafeInteger(raw.version) || raw.version < 1) {
        invalid("invalidatedThreads version invalid");
      }
      version = raw.version;
    }
    out.push({
      threadId,
      ...(summaryId !== undefined ? { summaryId } : {}),
      ...(version !== undefined ? { version } : {}),
    });
  }
  return out;
}

function optionalCount(value: unknown, field: string): number {
  if (value === undefined) return 0;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) invalid(`${field} invalid`);
  return value;
}

function optionalWarnings(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 16) invalid("warnings must be an array");
  const out: string[] = [];
  for (const warning of value) {
    if (typeof warning !== "string" || !WARNING_CODES.has(warning)) invalid("unknown warning code");
    out.push(warning);
  }
  return out;
}

function canonicalTimestamp(value: unknown): string {
  if (typeof value !== "string" || !ISO_UTC.test(value) || new Date(Date.parse(value)).toISOString() !== value) {
    invalid("invalid audit timestamp");
  }
  return value;
}

interface NormalizedAuditEntry {
  readonly recordId: string;
  readonly recordKind: CompanionRecord["kind"] | null;
  readonly outcome: CompanionForgetAuditOutcome;
  readonly errorCode: string | null;
  readonly stage: CompanionForgetAuditStage | null;
  readonly rolledBack: boolean;
  readonly deleted: boolean;
  readonly partial: boolean;
  readonly retiredCoreMemoryIds: readonly string[];
  readonly rejectedCoreMemoryProposalIds: readonly string[];
  readonly forgottenMessageIds: readonly string[];
  readonly taintedSelfRevisionIds: readonly string[];
  readonly invalidatedThreads: readonly CompanionForgetAuditThreadRef[];
  readonly invalidatedSummaryCandidateCount: number;
  readonly invalidatedSelfSuggestionCount: number;
  readonly warnings: readonly string[];
}

function normalizeEntry(entry: unknown): NormalizedAuditEntry {
  if (!isPlainRecord(entry)) invalid("audit entry must be a plain object");
  for (const key of Object.keys(entry)) {
    if (!ENTRY_KEYS.has(key)) invalid(`unknown audit field ${key}`);
  }
  const recordId = entry.recordId;
  if (typeof recordId !== "string" || recordId.length < 1 || recordId.length > 128 || recordId !== recordId.trim()) {
    invalid("invalid recordId");
  }
  const recordKind = entry.recordKind ?? null;
  if (recordKind !== null && (typeof recordKind !== "string" || !RECORD_KINDS.has(recordKind))) {
    invalid("invalid recordKind");
  }
  const outcome = entry.outcome;
  if (typeof outcome !== "string" || !OUTCOMES.has(outcome)) invalid("invalid outcome");
  const errorCode = entry.errorCode ?? null;
  if (errorCode !== null && (typeof errorCode !== "string" || !ERROR_CODE.test(errorCode))) {
    invalid("invalid errorCode");
  }
  const stage = entry.stage ?? null;
  if (stage !== null && (typeof stage !== "string" || !STAGE_SET.has(stage))) invalid("invalid stage");
  for (const flag of ["rolledBack", "deleted", "partial"] as const) {
    if (typeof entry[flag] !== "boolean") invalid(`invalid ${flag}`);
  }
  return {
    recordId,
    recordKind: recordKind as CompanionRecord["kind"] | null,
    outcome: outcome as CompanionForgetAuditOutcome,
    errorCode,
    stage: stage as CompanionForgetAuditStage | null,
    rolledBack: entry.rolledBack as boolean,
    deleted: entry.deleted as boolean,
    partial: entry.partial as boolean,
    retiredCoreMemoryIds: optionalStringArray(entry.retiredCoreMemoryIds, "retiredCoreMemoryIds"),
    rejectedCoreMemoryProposalIds: optionalStringArray(entry.rejectedCoreMemoryProposalIds, "rejectedCoreMemoryProposalIds"),
    forgottenMessageIds: optionalStringArray(entry.forgottenMessageIds, "forgottenMessageIds"),
    taintedSelfRevisionIds: optionalStringArray(entry.taintedSelfRevisionIds, "taintedSelfRevisionIds"),
    invalidatedThreads: optionalThreadRefs(entry.invalidatedThreads),
    invalidatedSummaryCandidateCount: optionalCount(entry.invalidatedSummaryCandidateCount, "invalidatedSummaryCandidateCount"),
    invalidatedSelfSuggestionCount: optionalCount(entry.invalidatedSelfSuggestionCount, "invalidatedSelfSuggestionCount"),
    warnings: optionalWarnings(entry.warnings),
  };
}

function jsonStrings(raw: unknown): string[] {
  try {
    const parsed: unknown = JSON.parse(String(raw));
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string");
  } catch {
    return [];
  }
}

function jsonThreads(raw: unknown): CompanionForgetAuditThreadRef[] {
  try {
    const parsed: unknown = JSON.parse(String(raw));
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is CompanionForgetAuditThreadRef =>
      typeof item === "object" && item !== null && typeof (item as { threadId?: unknown }).threadId === "string");
  } catch {
    return [];
  }
}

function asRecord(row: Record<string, unknown>): CompanionForgetAuditRecord {
  return {
    seq: Number(row.seq),
    auditId: String(row.audit_id),
    at: String(row.at),
    recordId: String(row.record_id),
    recordKind: (row.record_kind === null || row.record_kind === undefined)
      ? null
      : String(row.record_kind) as CompanionRecord["kind"],
    outcome: String(row.outcome) as CompanionForgetAuditOutcome,
    errorCode: row.error_code === null || row.error_code === undefined ? null : String(row.error_code),
    stage: row.stage === null || row.stage === undefined ? null : String(row.stage),
    rolledBack: Number(row.rolled_back) === 1,
    deleted: Number(row.deleted) === 1,
    partial: Number(row.partial) === 1,
    retiredCoreMemoryIds: jsonStrings(row.retired_core_memory_ids_json),
    rejectedCoreMemoryProposalIds: jsonStrings(row.rejected_core_memory_proposal_ids_json),
    forgottenMessageIds: jsonStrings(row.forgotten_message_ids_json),
    taintedSelfRevisionIds: jsonStrings(row.tainted_self_revision_ids_json),
    invalidatedThreads: jsonThreads(row.invalidated_threads_json),
    invalidatedSummaryCandidateCount: Number(row.invalidated_summary_candidate_count),
    invalidatedSelfSuggestionCount: Number(row.invalidated_self_suggestion_count),
    warnings: jsonStrings(row.warnings_json),
  };
}

export class CompanionForgetAuditStore {
  private readonly db: SqlDatabase;
  private readonly now: () => string;
  private readonly newId: () => string;

  constructor(db: SqlDatabase, options: CompanionForgetAuditStoreOptions = {}) {
    if (!isPlainRecord(options)) throw new CompanionForgetAuditError("COMPANION_FORGET_AUDIT_INVALID", "options invalid");
    const opts = options as CompanionForgetAuditStoreOptions;
    this.db = db;
    this.now = opts.now ?? (() => nowIso());
    this.newId = opts.newId ?? (() => `${COMPANION_FORGET_AUDIT_ID_PREFIX}${generateUlid()}`);
    ensureMigrations(this.db, "control");
    registerStoreDatabase(this, db);
  }

  /**
   * Append ONE audit row. The caller (CompanionForgetService) owns the savepoint that keeps a
   * failed append from affecting the forget result. This method never throws.
   */
  append(entry: CompanionForgetAuditEntry): DomainResult<{ readonly auditId: string; readonly seq: number }> {
    try {
      const e = normalizeEntry(entry);
      const auditId = this.newId();
      if (typeof auditId !== "string" || auditId.length < 1 || auditId.length > 128 || auditId !== auditId.trim()) {
        throw new CompanionForgetAuditError("COMPANION_FORGET_AUDIT_INVALID", "invalid audit id");
      }
      const at = canonicalTimestamp(this.now());
      const result = this.db.prepare(`
        INSERT INTO sf_companion_forget_audit(
          audit_id, at, record_id, record_kind, outcome, error_code, stage,
          rolled_back, deleted, partial,
          retired_core_memory_ids_json, rejected_core_memory_proposal_ids_json,
          forgotten_message_ids_json, tainted_self_revision_ids_json, invalidated_threads_json,
          invalidated_summary_candidate_count, invalidated_self_suggestion_count, warnings_json
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      `).run(
        auditId, at, e.recordId, e.recordKind, e.outcome, e.errorCode, e.stage,
        e.rolledBack ? 1 : 0, e.deleted ? 1 : 0, e.partial ? 1 : 0,
        JSON.stringify(e.retiredCoreMemoryIds), JSON.stringify(e.rejectedCoreMemoryProposalIds),
        JSON.stringify(e.forgottenMessageIds), JSON.stringify(e.taintedSelfRevisionIds),
        JSON.stringify(e.invalidatedThreads),
        e.invalidatedSummaryCandidateCount, e.invalidatedSelfSuggestionCount,
        JSON.stringify(e.warnings),
      );
      return okResult({ auditId, seq: Number(result.lastInsertRowid) });
    } catch (error) {
      if (error instanceof CompanionForgetAuditError) {
        return errResult(error.code, error.message);
      }
      return errResult("COMPANION_FORGET_AUDIT_FAILED", "companion forget audit write failed");
    }
  }

  /** Newest-first bounded read. Used only by the owner-authenticated read route/tests. */
  listRecent(limit: number = 50): CompanionForgetAuditRecord[] {
    const cap = Math.max(1, Math.min(Number.isFinite(limit) ? Math.floor(limit) : 50, 200));
    return this.db.prepare(
      "SELECT * FROM sf_companion_forget_audit ORDER BY seq DESC LIMIT ?",
    ).all(cap).map(asRecord);
  }

  getByAuditId(auditId: string): CompanionForgetAuditRecord | null {
    if (typeof auditId !== "string" || auditId.length === 0) return null;
    const row = this.db.prepare("SELECT * FROM sf_companion_forget_audit WHERE audit_id=?").get(auditId);
    return row ? asRecord(row) : null;
  }

  count(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM sf_companion_forget_audit").get();
    return Number(row?.n ?? 0);
  }
}
