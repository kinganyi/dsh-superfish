/**
 * Companion self-revision suggestion store (control database, migration 0039 / v54).
 *
 * Side-table only: this store never writes `sf_companion_self_revisions`, records, memory,
 * entitlements or context. It records host-generated suggestions that wait for an explicit
 * owner review and the durable review state. The one path that creates an owner draft is the
 * service's accept transaction, which calls the existing `CompanionSelfStore.createOwnerRevision`
 * with `activate: false` in the same connection.
 */
import {
  COMPANION_SELF_SUGGESTION_INVALID_REASONS,
  COMPANION_SELF_SUGGESTION_LIMITS as LIMITS,
  CompanionSelfSuggestionError,
  canonicalSelfSuggestionContent,
  canonicalSelfSuggestionReason,
  selfSuggestionDedupeKey,
  type CompanionSelfSuggestion,
  type CompanionSelfSuggestionInvalidReason,
  type CompanionSelfSuggestionReviewStatus,
  type CompanionSelfSuggestionView,
} from "../domain/companion-self-suggestion.ts";
import type { CompanionSelfContent } from "../domain/companion-self.ts";
import { errResult, okResult, type DomainResult } from "../domain/types.ts";
import { generateUlid, nowIso } from "../domain/ids.ts";
import { ensureMigrations } from "./migrator.ts";
import { inImmediateTx, type SqlDatabase } from "./sqlite-engine.ts";
import { registerStoreDatabase } from "./store-database.ts";
import { strOrNull } from "./store-helpers.ts";

type Row = Record<string, unknown>;

export interface CompanionSelfSuggestionStoreOptions {
  /** Canonical companion identity id (`sf_companion_identity.id`, same as profile id). */
  readonly companionId: string;
  readonly now?: () => string;
  readonly newId?: () => string;
}

export interface InsertSelfSuggestionInput {
  readonly sourceThreadId: string;
  readonly sourceSummaryId: string;
  readonly sourceSummaryVersion: number;
  readonly baseActiveRevisionId: string | null;
  readonly baseActiveRevisionVersion: number | null;
  readonly content: CompanionSelfContent;
  readonly reason: string;
  readonly proposedAt?: string;
}

export interface InsertSelfSuggestionResult {
  readonly inserted: boolean;
  readonly suggestion: CompanionSelfSuggestion | null;
  readonly duplicate?: "candidate";
}

const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const UNSAFE_ID = /[\u0000-\u0020\u007F-\u009F\u061C\u200B-\u200F\u2028\u2029\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/u;
const BLOCKING = "('pending','accepted','dismissed')";

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function canonicalId(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > LIMITS.idMaxChars
    || value.trim() !== value || !value.isWellFormed() || UNSAFE_ID.test(value)) {
    throw new CompanionSelfSuggestionError("SELF_SUGGESTION_INVALID", `自我修订候选 ${field} 无效`, { field });
  }
  return value;
}

function canonicalIso(value: unknown, field: string): string {
  if (typeof value !== "string" || !ISO_UTC.test(value)) {
    throw new CompanionSelfSuggestionError("SELF_SUGGESTION_INVALID", `自我修订候选 ${field} 必须为 UTC ISO 时间`, { field });
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || new Date(ms).toISOString() !== value) {
    throw new CompanionSelfSuggestionError("SELF_SUGGESTION_INVALID", `自我修订候选 ${field} 不是有效时间`, { field });
  }
  return value;
}

function isInvalidReason(value: unknown): value is CompanionSelfSuggestionInvalidReason {
  return typeof value === "string"
    && (COMPANION_SELF_SUGGESTION_INVALID_REASONS as readonly string[]).includes(value);
}

function asSuggestion(row: Row): CompanionSelfSuggestion {
  return {
    id: String(row.id),
    companionId: String(row.companion_id),
    sourceThreadId: String(row.source_thread_id),
    sourceSummaryId: String(row.source_summary_id),
    sourceSummaryVersion: Number(row.source_summary_version),
    baseActiveRevisionId: strOrNull(row.base_active_revision_id),
    baseActiveRevisionVersion: row.base_active_revision_version === null || row.base_active_revision_version === undefined
      ? null
      : Number(row.base_active_revision_version),
    content: {
      expression: String(row.expression),
      personality: String(row.personality),
      workPrinciples: String(row.work_principles),
      relationshipBoundaries: String(row.relationship_boundaries),
    },
    reason: String(row.reason),
    dedupeKey: String(row.dedupe_key),
    proposedAt: String(row.proposed_at),
    reviewStatus: String(row.review_status) as CompanionSelfSuggestionReviewStatus,
    reviewedAt: strOrNull(row.reviewed_at),
    acceptedRevisionId: strOrNull(row.accepted_revision_id),
    invalidReason: (strOrNull(row.invalid_reason) as CompanionSelfSuggestionInvalidReason | null),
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

function asView(row: Row): CompanionSelfSuggestionView {
  return {
    id: String(row.id),
    content: {
      expression: String(row.expression),
      personality: String(row.personality),
      workPrinciples: String(row.work_principles),
      relationshipBoundaries: String(row.relationship_boundaries),
    },
    reason: String(row.reason),
    proposedAt: String(row.proposed_at),
    sourceThreadId: String(row.source_thread_id),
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
    FROM sf_companion_self_suggestions c
    JOIN sf_companion_thread_summaries s ON s.id = c.source_summary_id
`;

export class CompanionSelfSuggestionStore {
  private readonly db: SqlDatabase;
  private readonly companionId: string;
  private readonly now: () => string;
  private readonly newId: () => string;

  constructor(db: SqlDatabase, options: CompanionSelfSuggestionStoreOptions) {
    if (!isPlainRecord(options)) {
      throw new CompanionSelfSuggestionError("SELF_SUGGESTION_INVALID", "CompanionSelfSuggestionStore options 缺失");
    }
    this.db = db;
    this.companionId = canonicalId(options.companionId, "companionId");
    this.now = options.now ?? (() => nowIso());
    this.newId = options.newId ?? (() => `csu_${generateUlid()}`);
    ensureMigrations(this.db, "control");
    registerStoreDatabase(this, db);
  }

  getCompanionId(): string {
    return this.companionId;
  }

  /** Internal transaction bridge: the service wraps accept + createOwnerRevision + update in one. */
  runInTransaction<T>(work: () => T): T {
    return inImmediateTx(this.db, work);
  }

  getSuggestion(id: string): CompanionSelfSuggestion | null {
    const sid = canonicalId(id, "suggestionId");
    const row = this.db.prepare("SELECT * FROM sf_companion_self_suggestions WHERE id=?").get(sid);
    return row ? asSuggestion(row) : null;
  }

  getView(id: string): CompanionSelfSuggestionView | null {
    const row = this.db.prepare(`${VIEW_SELECT} WHERE c.id=?`).get(id);
    return row ? asView(row) : null;
  }

  countPending(): number {
    const row = this.db.prepare(
      "SELECT COUNT(*) AS n FROM sf_companion_self_suggestions WHERE review_status='pending'",
    ).get();
    return Number(row?.n ?? 0);
  }

  /** Global pending list, newest first; only pending rows (reconcile happens in the service). */
  listPending(limit: number = LIMITS.defaultPageSize): CompanionSelfSuggestionView[] {
    const cap = Math.max(1, Math.min(Number.isFinite(limit) ? Math.floor(limit) : LIMITS.defaultPageSize, LIMITS.maxPageSize));
    return this.db.prepare(
      `${VIEW_SELECT} WHERE c.review_status='pending'
        ORDER BY c.proposed_at DESC, c.id ASC LIMIT ?`,
    ).all(cap).map(asView);
  }

  /** All pending raw rows across threads, for reconciliation (no limit). */
  listPendingCandidates(): CompanionSelfSuggestion[] {
    return this.db.prepare(
      "SELECT * FROM sf_companion_self_suggestions WHERE review_status='pending'",
    ).all().map(asSuggestion);
  }

  /** Accepted suggestion pointing at an owner draft id (provenance reverse lookup), or null. */
  suggestionForRevision(revisionId: string): CompanionSelfSuggestionView | null {
    if (typeof revisionId !== "string" || revisionId.length === 0) return null;
    const row = this.db.prepare(
      `${VIEW_SELECT} WHERE c.accepted_revision_id=? AND c.review_status='accepted' LIMIT 1`,
    ).get(revisionId);
    return row ? asView(row) : null;
  }

  /**
   * Insert one pending suggestion unless this companion already has a blocking suggestion with
   * the same (normalized four-field) dedupe key (pending/accepted/dismissed). Invalid rows do
   * not block a later re-proposal.
   */
  insertPending(input: InsertSelfSuggestionInput): DomainResult<InsertSelfSuggestionResult> {
    try {
      const sourceThreadId = canonicalId(input.sourceThreadId, "sourceThreadId");
      const sourceSummaryId = canonicalId(input.sourceSummaryId, "sourceSummaryId");
      const version = input.sourceSummaryVersion;
      if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) {
        throw new CompanionSelfSuggestionError("SELF_SUGGESTION_INVALID", "自我修订候选 sourceSummaryVersion 无效");
      }
      const baseId = input.baseActiveRevisionId === null || input.baseActiveRevisionId === undefined
        ? null
        : canonicalId(input.baseActiveRevisionId, "baseActiveRevisionId");
      const baseVersion = input.baseActiveRevisionVersion === null || input.baseActiveRevisionVersion === undefined
        ? null
        : input.baseActiveRevisionVersion;
      if (baseId === null) {
        if (baseVersion !== null) {
          throw new CompanionSelfSuggestionError("SELF_SUGGESTION_INVALID", "自我修订候选 base version 无效");
        }
      } else if (typeof baseVersion !== "number" || !Number.isSafeInteger(baseVersion) || baseVersion < 1) {
        throw new CompanionSelfSuggestionError("SELF_SUGGESTION_INVALID", "自我修订候选 base version 无效");
      }
      const content = canonicalSelfSuggestionContent(input.content);
      if (content === null) throw new CompanionSelfSuggestionError("SELF_SUGGESTION_INVALID", "自我修订候选 content 无效");
      const reason = canonicalSelfSuggestionReason(input.reason);
      if (reason === null) throw new CompanionSelfSuggestionError("SELF_SUGGESTION_INVALID", "自我修订候选 reason 无效");
      const proposedAt = canonicalIso(input.proposedAt === undefined ? this.now() : input.proposedAt, "proposedAt");
      const dedupeKey = selfSuggestionDedupeKey(content);

      return okResult(inImmediateTx(this.db, () => {
        const existing = this.db.prepare(
          `SELECT id FROM sf_companion_self_suggestions
            WHERE companion_id=? AND dedupe_key=? AND review_status IN ${BLOCKING} LIMIT 1`,
        ).get(this.companionId, dedupeKey);
        if (existing) return { inserted: false, suggestion: null, duplicate: "candidate" as const };

        const id = canonicalId(this.newId(), "suggestion id");
        this.db.prepare(`
          INSERT INTO sf_companion_self_suggestions(
            id, companion_id, source_thread_id, source_summary_id, source_summary_version,
            base_active_revision_id, base_active_revision_version,
            expression, personality, work_principles, relationship_boundaries,
            reason, dedupe_key, proposed_at, review_status, reviewed_at,
            accepted_revision_id, invalid_reason
          ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,'pending',NULL,NULL,NULL)
        `).run(
          id, this.companionId, sourceThreadId, sourceSummaryId, version,
          baseId, baseVersion, content.expression, content.personality, content.workPrinciples,
          content.relationshipBoundaries, reason, dedupeKey, proposedAt,
        );
        const row = this.db.prepare("SELECT * FROM sf_companion_self_suggestions WHERE id=?").get(id);
        if (!row) throw new CompanionSelfSuggestionError("SELF_SUGGESTION_STORAGE_FAILED", "自我修订候选写入后无法读取");
        return { inserted: true, suggestion: asSuggestion(row) };
      }));
    } catch (error) {
      if (error instanceof CompanionSelfSuggestionError) {
        return errResult(error.code, error.message, error.detail);
      }
      const message = error instanceof Error ? error.message : "self suggestion storage failed";
      if (/UNIQUE constraint failed/i.test(message)) {
        return okResult({ inserted: false, suggestion: null, duplicate: "candidate" as const });
      }
      return errResult("SELF_SUGGESTION_STORAGE_FAILED", "自我修订候选存储失败，未写入。", { cause: message });
    }
  }

  /** pending -> invalid (terminal). Returns true only when a pending row actually changed. */
  markInvalid(id: string, reason: CompanionSelfSuggestionInvalidReason, reviewedAt?: string): boolean {
    if (!isInvalidReason(reason)) {
      throw new CompanionSelfSuggestionError("SELF_SUGGESTION_INVALID", "invalid reason 无效");
    }
    const at = canonicalIso(reviewedAt === undefined ? this.now() : reviewedAt, "reviewedAt");
    const result = this.db.prepare(`
      UPDATE sf_companion_self_suggestions
         SET review_status='invalid', reviewed_at=?, invalid_reason=?
       WHERE id=? AND review_status='pending'
    `).run(at, reason, id);
    return Number(result.changes) === 1;
  }

  /** pending -> accepted. acceptedRevisionId is the inert owner draft id (status=draft). */
  markAccepted(id: string, acceptedRevisionId: string, reviewedAt?: string): boolean {
    const revisionId = canonicalId(acceptedRevisionId, "acceptedRevisionId");
    const at = canonicalIso(reviewedAt === undefined ? this.now() : reviewedAt, "reviewedAt");
    const result = this.db.prepare(`
      UPDATE sf_companion_self_suggestions
         SET review_status='accepted', reviewed_at=?, accepted_revision_id=?, invalid_reason=NULL
       WHERE id=? AND review_status='pending'
    `).run(at, revisionId, id);
    return Number(result.changes) === 1;
  }

  /** pending -> dismissed. Permanent; repeated call on a dismissed row is a no-op false. */
  markDismissed(id: string, reviewedAt?: string): boolean {
    const at = canonicalIso(reviewedAt === undefined ? this.now() : reviewedAt, "reviewedAt");
    const result = this.db.prepare(`
      UPDATE sf_companion_self_suggestions
         SET review_status='dismissed', reviewed_at=?, accepted_revision_id=NULL, invalid_reason=NULL
       WHERE id=? AND review_status='pending'
    `).run(at, id);
    return Number(result.changes) === 1;
  }

  /**
   * Forget propagation hook: invalidate every pending suggestion of the thread in the caller's
   * transaction (safe nested savepoint). Read-time reconciliation would also hide them, but
   * this durable write makes the forget visible immediately without a list call.
   */
  invalidateByThread(
    threadId: string,
    reason: CompanionSelfSuggestionInvalidReason = "source_summary_forgotten",
    reviewedAt?: string,
  ): DomainResult<{ readonly invalidated: number }> {
    try {
      const tid = canonicalId(threadId, "threadId");
      if (!isInvalidReason(reason)) return errResult("SELF_SUGGESTION_INVALID", "invalid reason 无效");
      const at = canonicalIso(reviewedAt === undefined ? this.now() : reviewedAt, "reviewedAt");
      const result = this.db.prepare(`
        UPDATE sf_companion_self_suggestions
           SET review_status='invalid', reviewed_at=?, invalid_reason=?
         WHERE source_thread_id=? AND review_status='pending'
      `).run(at, reason, tid);
      return okResult({ invalidated: Number(result.changes) });
    } catch (error) {
      if (error instanceof CompanionSelfSuggestionError) {
        return errResult(error.code, error.message, error.detail);
      }
      return errResult("SELF_SUGGESTION_STORAGE_FAILED", "自我修订候选存储失败。");
    }
  }
}
