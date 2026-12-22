/**
 * Companion summary-candidate store (control database, migration 0038 / v53).
 *
 * Side-table only: this store never writes `sf_companion_records`, memory, self revisions or
 * context. It records host-generated candidates that wait for an explicit owner review and the
 * durable review state. The one path that creates an ordinary record is the service's accept
 * transaction, which calls the existing `CompanionStore.saveRecord` in the same connection.
 */
import {
  COMPANION_SUMMARY_CANDIDATE_INVALID_REASONS,
  COMPANION_SUMMARY_CANDIDATE_KINDS,
  COMPANION_SUMMARY_CANDIDATE_LIMITS as LIMITS,
  CompanionSummaryCandidateError,
  canonicalSummaryCandidateText,
  normalizeSummaryCandidateText,
  summaryCandidateDedupeKey,
  type CompanionSummaryCandidate,
  type CompanionSummaryCandidateInvalidReason,
  type CompanionSummaryCandidateKind,
  type CompanionSummaryCandidateReviewStatus,
  type CompanionSummaryCandidateView,
} from "../domain/companion-summary-candidate.ts";
import { errResult, okResult, type DomainResult } from "../domain/types.ts";
import { generateUlid, nowIso } from "../domain/ids.ts";
import { ensureMigrations } from "./migrator.ts";
import { inImmediateTx, type SqlDatabase } from "./sqlite-engine.ts";
import { registerStoreDatabase } from "./store-database.ts";
import { strOrNull } from "./store-helpers.ts";

type Row = Record<string, unknown>;

export interface CompanionSummaryCandidateStoreOptions {
  readonly ownerId: string;
  readonly now?: () => string;
  readonly newId?: () => string;
}

export interface InsertSummaryCandidateInput {
  readonly threadId: string;
  readonly sourceSummaryId: string;
  readonly sourceSummaryVersion: number;
  readonly kind: CompanionSummaryCandidateKind;
  readonly text: string;
  readonly proposedAt?: string;
}

export interface InsertSummaryCandidateResult {
  readonly inserted: boolean;
  readonly candidate: CompanionSummaryCandidate | null;
  /** Why an otherwise valid candidate was skipped: same candidate key or same record text. */
  readonly duplicate?: "candidate" | "record";
}

const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const UNSAFE_ID = /[\u0000-\u0020\u007F-\u009F\u061C\u200B-\u200F\u2028\u2029\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/u;
const BLOCKING = "('pending','accepted','rejected')";

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function codePointLength(value: string): number {
  let count = 0;
  for (const _ of value) count += 1;
  return count;
}

function canonicalId(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > LIMITS.idMaxChars
    || value.trim() !== value || !value.isWellFormed() || UNSAFE_ID.test(value)) {
    throw new CompanionSummaryCandidateError("CANDIDATE_INVALID", `候选 ${field} 无效`, { field });
  }
  return value;
}

function canonicalIso(value: unknown, field: string): string {
  if (typeof value !== "string" || !ISO_UTC.test(value)) {
    throw new CompanionSummaryCandidateError("CANDIDATE_INVALID", `候选 ${field} 必须为 UTC ISO 时间`, { field });
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || new Date(ms).toISOString() !== value) {
    throw new CompanionSummaryCandidateError("CANDIDATE_INVALID", `候选 ${field} 不是有效时间`, { field });
  }
  return value;
}

function isKind(value: unknown): value is CompanionSummaryCandidateKind {
  return typeof value === "string"
    && (COMPANION_SUMMARY_CANDIDATE_KINDS as readonly string[]).includes(value);
}

function isInvalidReason(value: unknown): value is CompanionSummaryCandidateInvalidReason {
  return typeof value === "string"
    && (COMPANION_SUMMARY_CANDIDATE_INVALID_REASONS as readonly string[]).includes(value);
}

function asCandidate(row: Row): CompanionSummaryCandidate {
  return {
    id: String(row.id),
    ownerId: String(row.owner_id),
    threadId: String(row.thread_id),
    sourceSummaryId: String(row.source_summary_id),
    sourceSummaryVersion: Number(row.source_summary_version),
    kind: String(row.kind) as CompanionSummaryCandidateKind,
    text: String(row.text),
    dedupeKey: String(row.dedupe_key),
    proposedAt: String(row.proposed_at),
    reviewStatus: String(row.review_status) as CompanionSummaryCandidateReviewStatus,
    reviewedAt: strOrNull(row.reviewed_at),
    acceptedRecordId: strOrNull(row.accepted_record_id),
    invalidReason: (strOrNull(row.invalid_reason) as CompanionSummaryCandidateInvalidReason | null),
  };
}

function parseIds(raw: unknown): string[] {
  try {
    const parsed: unknown = JSON.parse(String(raw));
    if (!Array.isArray(parsed) || parsed.some((entry) => typeof entry !== "string")) {
      throw new Error("not a string array");
    }
    return parsed as string[];
  } catch {
    return [];
  }
}

function asView(row: Row): CompanionSummaryCandidateView {
  return {
    id: String(row.id),
    threadId: String(row.thread_id),
    kind: String(row.kind) as CompanionSummaryCandidateKind,
    text: String(row.text),
    proposedAt: String(row.proposed_at),
    sourceSummaryId: String(row.source_summary_id),
    sourceSummaryVersion: Number(row.source_summary_version),
    sourceCoveredStartSeq: Number(row.source_covered_start_seq),
    sourceCoveredEndSeq: Number(row.source_covered_end_seq),
    sourceMessageIds: parseIds(row.source_message_ids_json),
  };
}

const VIEW_SELECT = `
  SELECT c.*, s.covered_start_seq AS source_covered_start_seq,
         s.covered_end_seq AS source_covered_end_seq,
         s.source_message_ids_json AS source_message_ids_json
    FROM sf_companion_summary_candidates c
    JOIN sf_companion_thread_summaries s ON s.id = c.source_summary_id
`;

export class CompanionSummaryCandidateStore {
  private readonly db: SqlDatabase;
  private readonly ownerId: string;
  private readonly now: () => string;
  private readonly newId: () => string;

  constructor(db: SqlDatabase, options: CompanionSummaryCandidateStoreOptions) {
    if (!isPlainRecord(options)) {
      throw new CompanionSummaryCandidateError("CANDIDATE_INVALID", "CompanionSummaryCandidateStore options 缺失");
    }
    this.db = db;
    this.ownerId = canonicalId(options.ownerId, "ownerId");
    this.now = options.now ?? (() => nowIso());
    this.newId = options.newId ?? (() => `csc_${generateUlid()}`);
    ensureMigrations(this.db, "control");
    registerStoreDatabase(this, db);
  }

  getOwnerId(): string {
    return this.ownerId;
  }

  /**
   * Internal transaction bridge: the service wraps accept + saveRecord + candidate update in one
   * BEGIN IMMEDIATE (savepoints make the store's own writes atomic with it).
   */
  runInTransaction<T>(work: () => T): T {
    return inImmediateTx(this.db, work);
  }

  getCandidate(id: string): CompanionSummaryCandidate | null {
    const cid = canonicalId(id, "candidateId");
    const row = this.db.prepare("SELECT * FROM sf_companion_summary_candidates WHERE id=?").get(cid);
    return row ? asCandidate(row) : null;
  }

  getView(id: string): CompanionSummaryCandidateView | null {
    const row = this.db.prepare(`${VIEW_SELECT} WHERE c.id=?`).get(id);
    return row ? asView(row) : null;
  }

  countPending(threadId: string): number {
    const row = this.db.prepare(
      "SELECT COUNT(*) AS n FROM sf_companion_summary_candidates WHERE thread_id=? AND review_status='pending'",
    ).get(threadId);
    return Number(row?.n ?? 0);
  }

  listPending(threadId: string, limit: number = LIMITS.defaultPageSize): CompanionSummaryCandidateView[] {
    const cap = Math.max(1, Math.min(Number.isFinite(limit) ? Math.floor(limit) : LIMITS.defaultPageSize, LIMITS.maxPageSize));
    return this.db.prepare(
      `${VIEW_SELECT} WHERE c.thread_id=? AND c.review_status='pending'
        ORDER BY c.proposed_at DESC, c.id ASC LIMIT ?`,
    ).all(threadId, cap).map(asView);
  }

  listPendingCandidates(threadId: string): CompanionSummaryCandidate[] {
    return this.db.prepare(
      "SELECT * FROM sf_companion_summary_candidates WHERE thread_id=? AND review_status='pending'",
    ).all(threadId).map(asCandidate);
  }

  /** Accepted candidate for an ordinary record id (provenance reverse lookup), or null. */
  candidateForRecord(recordId: string): CompanionSummaryCandidateView | null {
    if (typeof recordId !== "string" || recordId.length === 0) return null;
    const row = this.db.prepare(
      `${VIEW_SELECT} WHERE c.accepted_record_id=? AND c.review_status='accepted' LIMIT 1`,
    ).get(recordId);
    return row ? asView(row) : null;
  }

  /**
   * Insert one pending candidate unless the owner already has a blocking candidate with the same
   * dedupe key (pending/accepted/rejected) or a current ordinary record with the same normalized
   * text. Invalid rows do not block a later re-proposal.
   */
  insertPending(input: InsertSummaryCandidateInput): DomainResult<InsertSummaryCandidateResult> {
    try {
      const threadId = canonicalId(input.threadId, "threadId");
      const sourceSummaryId = canonicalId(input.sourceSummaryId, "sourceSummaryId");
      const version = input.sourceSummaryVersion;
      if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) {
        throw new CompanionSummaryCandidateError("CANDIDATE_INVALID", "候选 sourceSummaryVersion 无效");
      }
      if (!isKind(input.kind)) throw new CompanionSummaryCandidateError("CANDIDATE_INVALID", "候选 kind 无效");
      const text = canonicalSummaryCandidateText(input.text);
      if (text === null) throw new CompanionSummaryCandidateError("CANDIDATE_INVALID", "候选 text 无效");
      const proposedAt = canonicalIso(input.proposedAt === undefined ? this.now() : input.proposedAt, "proposedAt");
      const dedupeKey = summaryCandidateDedupeKey(text);

      return okResult(inImmediateTx(this.db, () => {
        const existing = this.db.prepare(
          `SELECT id FROM sf_companion_summary_candidates
            WHERE owner_id=? AND dedupe_key=? AND review_status IN ${BLOCKING} LIMIT 1`,
        ).get(this.ownerId, dedupeKey);
        if (existing) return { inserted: false, candidate: null, duplicate: "candidate" as const };

        const recordDupe = this.hasCurrentRecordText(text);
        if (recordDupe) return { inserted: false, candidate: null, duplicate: "record" as const };

        const id = canonicalId(this.newId(), "candidate id");
        this.db.prepare(`
          INSERT INTO sf_companion_summary_candidates(
            id, owner_id, thread_id, source_summary_id, source_summary_version, kind, text,
            dedupe_key, proposed_at, review_status, reviewed_at, accepted_record_id, invalid_reason
          ) VALUES (?,?,?,?,?,?,?,?,?,'pending',NULL,NULL,NULL)
        `).run(id, this.ownerId, threadId, sourceSummaryId, version, input.kind, text, dedupeKey, proposedAt);
        const row = this.db.prepare("SELECT * FROM sf_companion_summary_candidates WHERE id=?").get(id);
        if (!row) throw new CompanionSummaryCandidateError("CANDIDATE_STORAGE_FAILED", "候选写入后无法读取");
        return { inserted: true, candidate: asCandidate(row) };
      }));
    } catch (error) {
      if (error instanceof CompanionSummaryCandidateError) {
        return errResult(error.code, error.message, error.detail);
      }
      const message = error instanceof Error ? error.message : "candidate storage failed";
      if (/UNIQUE constraint failed/i.test(message)) {
        return okResult({ inserted: false, candidate: null, duplicate: "candidate" as const });
      }
      return errResult("CANDIDATE_STORAGE_FAILED", "候选存储失败，未写入。", { cause: message });
    }
  }

  /** True when a current ordinary record already has the same normalized text (skip rule). */
  hasCurrentRecordText(text: string): boolean {
    const want = normalizeSummaryCandidateText(text);
    const rows = this.db.prepare("SELECT text FROM sf_companion_records WHERE current=1").all();
    for (const row of rows) {
      if (normalizeSummaryCandidateText(String(row.text ?? "")) === want) return true;
    }
    return false;
  }

  /** pending -> invalid (terminal). Returns true only when a pending row actually changed. */
  markInvalid(id: string, reason: CompanionSummaryCandidateInvalidReason, reviewedAt?: string): boolean {
    if (!isInvalidReason(reason)) throw new CompanionSummaryCandidateError("CANDIDATE_INVALID", "invalid reason 无效");
    const at = canonicalIso(reviewedAt === undefined ? this.now() : reviewedAt, "reviewedAt");
    const result = this.db.prepare(`
      UPDATE sf_companion_summary_candidates
         SET review_status='invalid', reviewed_at=?, invalid_reason=?
       WHERE id=? AND review_status='pending'
    `).run(at, reason, id);
    return Number(result.changes) === 1;
  }

  /** pending -> accepted. The record id is the ordinary sf_companion_records.id. */
  markAccepted(id: string, acceptedRecordId: string, reviewedAt?: string): boolean {
    const at = canonicalIso(reviewedAt === undefined ? this.now() : reviewedAt, "reviewedAt");
    const result = this.db.prepare(`
      UPDATE sf_companion_summary_candidates
         SET review_status='accepted', reviewed_at=?, accepted_record_id=?, invalid_reason=NULL
       WHERE id=? AND review_status='pending'
    `).run(at, acceptedRecordId, id);
    return Number(result.changes) === 1;
  }

  /** pending -> rejected. Permanent; repeated call on a rejected row is a no-op false. */
  markRejected(id: string, reviewedAt?: string): boolean {
    const at = canonicalIso(reviewedAt === undefined ? this.now() : reviewedAt, "reviewedAt");
    const result = this.db.prepare(`
      UPDATE sf_companion_summary_candidates
         SET review_status='rejected', reviewed_at=?, accepted_record_id=NULL, invalid_reason=NULL
       WHERE id=? AND review_status='pending'
    `).run(at, id);
    return Number(result.changes) === 1;
  }

  /**
   * Forget propagation hook: invalidate every pending candidate of the thread in the caller's
   * transaction (safe nested savepoint). Read-time reconciliation would also hide them, but
   * this durable write makes the forget visible immediately without a list call.
   */
  invalidateByThread(
    threadId: string,
    reason: CompanionSummaryCandidateInvalidReason = "source_summary_forgotten",
    reviewedAt?: string,
  ): DomainResult<{ readonly invalidated: number }> {
    try {
      const tid = canonicalId(threadId, "threadId");
      if (!isInvalidReason(reason)) {
        return errResult("CANDIDATE_INVALID", "invalid reason 无效");
      }
      const at = canonicalIso(reviewedAt === undefined ? this.now() : reviewedAt, "reviewedAt");
      const result = this.db.prepare(`
        UPDATE sf_companion_summary_candidates
           SET review_status='invalid', reviewed_at=?, invalid_reason=?
         WHERE thread_id=? AND review_status='pending'
      `).run(at, reason, tid);
      return okResult({ invalidated: Number(result.changes) });
    } catch (error) {
      if (error instanceof CompanionSummaryCandidateError) {
        return errResult(error.code, error.message, error.detail);
      }
      return errResult("CANDIDATE_STORAGE_FAILED", "候选存储失败。");
    }
  }
}
