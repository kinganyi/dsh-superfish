/**
 * Companion forget propagation (Phase II P2) — owner-trusted, synchronous, model-free.
 *
 * Scope: forget ONE ordinary owner-confirmed record (`sf_companion_records`, all versions and
 * its FTS row) and propagate the fact to the host-owned derived surfaces that can still repeat
 * it:
 *   - active core-memory entries whose `sourceRefs` contain the record id (retired, kept as
 *     terminal audit history by the core-memory store);
 *   - pending core-memory proposals whose `sourceRefs` contain the record id (rejected);
 *   - the thread summary of the thread that owns the record's source message, if any. It is
 *     invalidated as a whole (conservatively, even when the summary's explicit source list does
 *     not name that message) with the persisted stale reason `source_forgotten`. The summary row
 *     and its history are retained, terminal and unusable; no text is deleted.
 *   - every SelfRevision whose sourceRefs contains this record id is source-tainted (append-only
 *     `sf_companion_self_source_taints`, ids only). A tainted revision can never be active
 *     context and can never be activated or rolled back; its stored status is not rewritten.
 *   - the record's source message gets a durable append-only tombstone
 *     (`sf_companion_forgotten_messages`). The owner's chat message stays visible with its
 *     original text/sources/copy, but it is excluded from model history (legacy and Context V2),
 *     from thread-summary generator input/rolling, from pending proposals and from saving or
 *     dismissing a proposal from that source. A tombstone carries ids/timestamp only, no text.
 *
 * Order: read the target and collect every dependency first, then retire active core entries,
 * reject pending proposals, invalidate the thread summary, and only then hard-delete the record.
 * A failure never reports success.
 *
 * Atomicity: the three concrete stores register their SQLite handle in an internal WeakMap
 * (`store-database.ts`). When every configured store provably shares one underlying connection
 * (the production control DB case), the whole operation runs inside ONE `BEGIN IMMEDIATE`
 * transaction; the stores' own `inImmediateTx` calls become savepoints, and any failure rolls
 * every step back before this service returns an error with `rolledBack: true` and an empty
 * report. When a store is a wrapper/fake or lives on another connection, the service runs the
 * same order sequentially, stops at the first failure and returns `ok:false` with the completed
 * ids in `detail.report`, `deleted` reflecting whether the record is really gone and
 * `partial: true` when any side effect remains. There is no compensation/un-retire: a partial
 * failure is disclosed, not hidden; calling forget again later retries only what is still
 * eligible because retired/rejected/stale rows are no longer listed as active/pending.
 *
 * Trust: the service is a host-trusted owner gesture. The owner id is the fixed literal
 * `"owner"`; payloads carrying ownerId/actor/role/author/status or any option other than `note`
 * are rejected. Core-memory and thread-summary store bindings are checked at construction.
 * Results contain ids, kinds and counters only — never record/memory/summary text, sources or
 * FTS tokens. When an optional auditStore is injected, one append-only ids/counts/codes row is
 * written to sf_companion_forget_audit (migration 0040 / v55) best-effort; an audit failure
 * never changes ok/deleted/partial (auditId:null + FORGET_AUDIT_NOT_RECORDED only).
 *
 * S3 closure (in scope here): an accepted summary candidate is saved with messageId=null, so
 * candidateForRecord(recordId) supplies its thread (H1); every SelfRevision whose sourceRefs
 * names an invalidated thread_summary is tainted through taintByThreadSummary (H2), which also
 * covers the accepted self-suggestion draft (H3).
 *
 * Explicitly NOT implemented (out of scope): a general provenance DAG graph,
 * database/provider KV blobs, automatic expiry
 * cleanup, physical erasure of retained history rows (the separate companion-purge-service
 * core, not this API — the source message is tombstoned for model-facing paths, not
 * removed), or any HTTP API/UI. Optional dependency stores that are not
 * injected leave the record deletion working but add the warning
 * `DEPENDENCY_STORE_NOT_CONFIGURED` because absence of derived references cannot be verified.
 */
import {
  COMPANION_CORE_MEMORY_LIMITS,
  type CompanionCoreMemoryEntry,
} from "../domain/companion-core-memory.ts";
import { isCompanionRecordKind, type CompanionRecord } from "../domain/companion.ts";
import { errResult, okResult, type DomainResult } from "../domain/types.ts";
import type { CompanionCoreMemoryStore } from "../storage/companion-core-memory-store.ts";
import type { CompanionStore } from "../storage/companion-store.ts";
import type { CompanionSelfStore } from "../storage/companion-self-store.ts";
import type { CompanionSummaryCandidateStore } from "../storage/companion-summary-candidate-store.ts";
import type { CompanionSelfSuggestionStore } from "../storage/companion-self-suggestion-store.ts";
import type { CompanionThreadSummaryStore } from "../storage/companion-thread-summary-store.ts";
import type { CompanionForgetAuditEntry, CompanionForgetAuditSink } from "../storage/companion-forget-audit-store.ts";
import { inImmediateTx, unwrapRawSqliteDb, type SqlDatabase } from "../storage/sqlite-engine.ts";
import { storeDatabaseOf } from "../storage/store-database.ts";

/** Fixed owner id; there is no caller-selectable owner in this API. */
export const COMPANION_FORGET_SERVICE_OWNER_ID = "owner" as const;

/** Persisted stale reason given to a thread summary invalidated by forgetting a source record. */
export const COMPANION_FORGET_THREAD_STALE_REASON = "source_forgotten" as const;

/** Warning code when core-memory or thread-summary propagation was not configured. */
export const COMPANION_FORGET_DEPENDENCY_WARNING = "DEPENDENCY_STORE_NOT_CONFIGURED" as const;

/** Warning code when the optional audit row could not be written (forget itself succeeded). */
export const COMPANION_FORGET_AUDIT_WARNING = "FORGET_AUDIT_NOT_RECORDED" as const;

export type CompanionForgetWarning =
  | typeof COMPANION_FORGET_DEPENDENCY_WARNING
  | typeof COMPANION_FORGET_AUDIT_WARNING;

/** Decision-note prefix written to retired/rejected core-memory rows (after normalisation). */
const SOURCE_FORGOTTEN_PREFIX = "source forgotten: ";

export type CompanionForgetErrorCode =
  | "FORGET_INVALID"
  | "FORGET_FORBIDDEN"
  | "FORGET_NOT_FOUND"
  | "FORGET_CORE_MEMORY_FAILED"
  | "FORGET_THREAD_SUMMARY_FAILED"
  | "FORGET_SELF_REVISION_FAILED"
  | "FORGET_RECORD_DELETE_FAILED"
  | "FORGET_STORAGE_FAILED";

const ERROR_MESSAGES: Readonly<Record<CompanionForgetErrorCode, string>> = Object.freeze({
  FORGET_INVALID: "忘记请求无效，未删除任何内容。",
  FORGET_FORBIDDEN: "忘记请求不能指定调用方身份、状态或归属，未删除任何内容。",
  FORGET_NOT_FOUND: "记录不存在或已被删除。",
  FORGET_CORE_MEMORY_FAILED: "相关核心记忆未能全部处理，记录未删除。",
  FORGET_THREAD_SUMMARY_FAILED: "相关对话摘要未能失效，记录未删除。",
  FORGET_SELF_REVISION_FAILED: "相关自我修订未能全部处理，记录未删除。",
  FORGET_RECORD_DELETE_FAILED: "记录未能删除。",
  FORGET_STORAGE_FAILED: "忘记操作未能完成，未报告成功。",
});

/** Where the failure happened; safe, fixed identifiers for callers/tests. */
export type CompanionForgetStage =
  | "load_record"
  | "load_core_memory"
  | "load_thread"
  | "core_retire"
  | "core_reject"
  | "message_tombstone"
  | "thread_summary_invalidate"
  | "self_revision_taint"
  | "record_delete";

export interface CompanionForgottenThreadSummary {
  readonly threadId: string;
  readonly summaryId?: string;
  readonly version?: number;
}

export interface CompanionForgetReport {
  readonly recordId: string;
  readonly kind: CompanionRecord["kind"];
  readonly deleted: boolean;
  readonly retiredCoreMemoryIds: readonly string[];
  readonly rejectedCoreMemoryProposalIds: readonly string[];
  /** Source messages that received a durable forget tombstone during this call (ids only). */
  readonly forgottenMessageIds: readonly string[];
  /** Self revisions source-tainted by this call (ids only; their stored status is unchanged). */
  readonly taintedSelfRevisionIds: readonly string[];
  readonly invalidatedThreads: readonly CompanionForgottenThreadSummary[];
  readonly warnings: readonly CompanionForgetWarning[];
  readonly partial: boolean;
  /** The audit row id when an audit store was configured and the row was written. */
  readonly auditId?: string | null;
}

export interface CompanionForgetOptions {
  /** Optional owner note stored (bounded, content-free apart from this note) on affected rows. */
  readonly note?: string;
}

/** Narrow structural injections so tests can pass honest delegating (or failing) wrappers. */
export type CompanionForgetRecordStore = Pick<
  CompanionStore, "getRecord" | "deleteRecord" | "threadIdOfMessage" | "markMessageForgotten"
>;
export type CompanionForgetCoreMemoryStore = Pick<
  CompanionCoreMemoryStore, "getBinding" | "listActive" | "listPending" | "retireOwnerEntry" | "rejectProposal"
>;
export type CompanionForgetThreadSummaryStore = Pick<
  CompanionThreadSummaryStore, "getBinding" | "invalidate"
>;
export type CompanionForgetSelfRevisionStore = Pick<
  CompanionSelfStore, "getIdentity" | "taintByRecord"
> & Partial<Pick<CompanionSelfStore, "taintByThreadSummary">>;
export type CompanionForgetSummaryCandidateStore = Pick<
  CompanionSummaryCandidateStore, "invalidateByThread"
> & Partial<Pick<CompanionSummaryCandidateStore, "candidateForRecord">>;

export interface CompanionForgetServiceOptions {
  readonly recordStore: CompanionForgetRecordStore;
  readonly coreMemoryStore?: CompanionForgetCoreMemoryStore;
  readonly threadSummaryStore?: CompanionForgetThreadSummaryStore;
  /** Optional SelfRevision taint store; absent skips SelfRevision propagation with a warning. */
  readonly selfRevisionStore?: CompanionForgetSelfRevisionStore;
  /** Optional summary-candidate store; absent means read-time candidate invalidation still applies. */
  readonly summaryCandidateStore?: CompanionForgetSummaryCandidateStore;
  /** Optional self-revision-suggestion store; absent means read-time suggestion invalidation still applies. */
  readonly selfSuggestionStore?: Pick<CompanionSelfSuggestionStore, "invalidateByThread">;
  /** Optional append-only audit sink; absent = no audit row (never a gate on forget). */
  readonly auditStore?: CompanionForgetAuditSink;
}

const RECORD_ID_FORMAT = /^cr_[A-Za-z0-9][A-Za-z0-9._:-]{0,124}$/;
const RECORD_ID_MAX_CHARS = 128;
/** C0/C1 controls, bidi overrides/isolates, zero-width and line/paragraph separators. */
const UNSAFE_NOTE = /[\u0000-\u001F\u007F-\u009F\u061C\u200B-\u200F\u2028\u2029\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/u;
const UNICODE_SPACES = /[\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000]+/gu;
const CAUSE_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
const FORGED_PAYLOAD_KEYS = new Set([
  "ownerId", "owner_id", "owner", "actor", "actorId", "role", "author", "authorId",
  "requestedBy", "status", "deleted", "version", "now", "trustedSource", "trustSource",
]);
const SERVICE_OPTION_KEYS = new Set([
  "recordStore", "coreMemoryStore", "threadSummaryStore", "selfRevisionStore", "summaryCandidateStore",
  "selfSuggestionStore", "auditStore",
]);
const OPTION_KEYS = new Set(["note"]);

interface WorkState {
  readonly recordId: string;
  readonly kind: CompanionRecord["kind"];
  readonly warnings: CompanionForgetWarning[];
  readonly retired: string[];
  readonly rejected: string[];
  readonly forgotten: string[];
  readonly tainted: string[];
  readonly invalidated: CompanionForgottenThreadSummary[];
  invalidatedSummaryCandidateCount: number;
  invalidatedSelfSuggestionCount: number;
  deleted: boolean;
}

interface ExecuteOutcome {
  readonly report: CompanionForgetReport;
  readonly invalidatedSummaryCandidateCount: number;
  readonly invalidatedSelfSuggestionCount: number;
}

/** Internal control-flow sentinel: target is absent, so nothing was touched. */
class ForgetNotFound extends Error {}

/** Internal control-flow sentinel: the operation failed at a recorded stage. */
class ForgetFailure extends Error {
  constructor(
    readonly code: CompanionForgetErrorCode,
    readonly kind: CompanionRecord["kind"] | null,
    readonly stage: CompanionForgetStage,
    readonly state: WorkState | null,
    readonly causeCode?: string,
  ) {
    super(code);
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasMethods(value: unknown, names: readonly string[]): boolean {
  if ((typeof value !== "object" && typeof value !== "function") || value === null) return false;
  return names.every((name) => typeof (value as Record<string, unknown>)[name] === "function");
}

function codePointLength(value: string): number {
  let count = 0;
  for (const _ of value) count += 1;
  return count;
}

function isForgetRecordId(value: unknown): value is string {
  return typeof value === "string"
    && value.length <= RECORD_ID_MAX_CHARS
    && value.isWellFormed()
    && RECORD_ID_FORMAT.test(value);
}

function safeCauseCode(result: unknown): string | undefined {
  if (typeof result !== "object" || result === null) return undefined;
  const code = (result as { code?: unknown }).code;
  return typeof code === "string" && CAUSE_CODE.test(code) ? code : undefined;
}

type ParsedOptions =
  | { readonly ok: true; readonly note: string | null }
  | { readonly ok: false; readonly code: "FORGET_INVALID" | "FORGET_FORBIDDEN"; readonly field: string };

/** Validate the only payload option, `note`, and normalise it like the core-memory store does. */
function parseOptions(raw: unknown): ParsedOptions {
  if (raw === undefined) return { ok: true, note: null };
  if (!isPlainRecord(raw)) return { ok: false, code: "FORGET_INVALID", field: "options" };
  for (const key of Object.keys(raw)) {
    if (!OPTION_KEYS.has(key)) {
      return {
        ok: false,
        code: FORGED_PAYLOAD_KEYS.has(key) ? "FORGET_FORBIDDEN" : "FORGET_INVALID",
        field: key,
      };
    }
  }
  const rawNote = raw.note;
  if (rawNote === undefined) return { ok: true, note: null };
  if (typeof rawNote !== "string" || !rawNote.isWellFormed() || UNSAFE_NOTE.test(rawNote)) {
    return { ok: false, code: "FORGET_INVALID", field: "note" };
  }
  const note = rawNote.normalize("NFC").replace(UNICODE_SPACES, " ").replace(/ +/g, " ").trim();
  if (note.length === 0) return { ok: false, code: "FORGET_INVALID", field: "note" };
  return { ok: true, note };
}

function forgetReason(recordId: string, note: string | null): string {
  return `${SOURCE_FORGOTTEN_PREFIX}${recordId}${note === null ? "" : ` — ${note}`}`;
}

function emptyReport(
  recordId: string,
  kind: CompanionRecord["kind"],
  warnings: readonly CompanionForgetWarning[],
): CompanionForgetReport {
  return {
    recordId,
    kind,
    deleted: false,
    retiredCoreMemoryIds: [],
    rejectedCoreMemoryProposalIds: [],
    forgottenMessageIds: [],
    taintedSelfRevisionIds: [],
    invalidatedThreads: [],
    warnings: [...warnings],
    partial: false,
  };
}

function reportFromState(state: WorkState, partial: boolean): CompanionForgetReport {
  return {
    recordId: state.recordId,
    kind: state.kind,
    deleted: state.deleted,
    retiredCoreMemoryIds: [...state.retired],
    rejectedCoreMemoryProposalIds: [...state.rejected],
    forgottenMessageIds: [...state.forgotten],
    taintedSelfRevisionIds: [...state.tainted],
    invalidatedThreads: state.invalidated.map((entry) => ({ ...entry })),
    warnings: [...state.warnings],
    partial,
  };
}

function hasSideEffects(state: WorkState): boolean {
  return state.deleted || state.retired.length > 0 || state.rejected.length > 0
    || state.forgotten.length > 0 || state.tainted.length > 0 || state.invalidated.length > 0;
}

function sourceRefsInclude(entry: CompanionCoreMemoryEntry, recordId: string): boolean {
  return !!entry && Array.isArray(entry.sourceRefs) && entry.sourceRefs.includes(recordId);
}

function failureDetail(
  failure: ForgetFailure,
  report: CompanionForgetReport | undefined,
  rolledBack: boolean,
): Readonly<Record<string, unknown>> {
  return {
    ...(report ? { report } : {}),
    rolledBack,
    stage: failure.stage,
    ...(failure.causeCode ? { causeCode: failure.causeCode } : {}),
  };
}

/**
 * Owner-trusted forget propagation service. Construction validates the injected stores and
 * their owner bindings; `forgetRecord` is synchronous and never invokes a model, route or UI.
 */
export class CompanionForgetService {
  private readonly recordStore: CompanionForgetRecordStore;
  private readonly coreMemoryStore?: CompanionForgetCoreMemoryStore;
  private readonly threadSummaryStore?: CompanionForgetThreadSummaryStore;
  private readonly selfRevisionStore?: CompanionForgetSelfRevisionStore;
  private readonly summaryCandidateStore?: CompanionForgetSummaryCandidateStore;
  private readonly selfSuggestionStore?: Pick<CompanionSelfSuggestionStore, "invalidateByThread">;
  private readonly auditStore?: CompanionForgetAuditSink;

  constructor(options: CompanionForgetServiceOptions) {
    if (!isPlainRecord(options)) throw new Error("CompanionForgetService options 缺失");
    for (const key of Object.keys(options)) {
      if (!SERVICE_OPTION_KEYS.has(key)) throw new Error(`CompanionForgetService 不接受选项 ${key}`);
    }
    if (!hasMethods(options.recordStore, ["getRecord", "deleteRecord", "threadIdOfMessage", "markMessageForgotten"])) {
      throw new Error("CompanionForgetService 需要可用的 recordStore");
    }
    if (options.coreMemoryStore !== undefined
      && !hasMethods(options.coreMemoryStore, ["getBinding", "listActive", "listPending", "retireOwnerEntry", "rejectProposal"])) {
      throw new Error("CompanionForgetService coreMemoryStore 缺少所需方法");
    }
    if (options.threadSummaryStore !== undefined
      && !hasMethods(options.threadSummaryStore, ["getBinding", "invalidate"])) {
      throw new Error("CompanionForgetService threadSummaryStore 缺少所需方法");
    }
    if (options.selfRevisionStore !== undefined
      && !hasMethods(options.selfRevisionStore, ["getIdentity", "taintByRecord"])) {
      throw new Error("CompanionForgetService selfRevisionStore 缺少所需方法");
    }
    if (options.summaryCandidateStore !== undefined
      && !hasMethods(options.summaryCandidateStore, ["invalidateByThread"])) {
      throw new Error("CompanionForgetService summaryCandidateStore 缺少所需方法");
    }
    if (options.selfSuggestionStore !== undefined
      && !hasMethods(options.selfSuggestionStore, ["invalidateByThread"])) {
      throw new Error("CompanionForgetService selfSuggestionStore 缺少所需方法");
    }
    if (options.auditStore !== undefined && !hasMethods(options.auditStore, ["append"])) {
      throw new Error("CompanionForgetService auditStore 缺少所需方法");
    }
    if (options.coreMemoryStore !== undefined) {
      const binding = options.coreMemoryStore.getBinding();
      if (!binding || binding.ownerId !== COMPANION_FORGET_SERVICE_OWNER_ID) {
        throw new Error("CompanionForgetService coreMemoryStore ownerId 必须为固定主人 owner");
      }
    }
    if (options.threadSummaryStore !== undefined) {
      const binding = options.threadSummaryStore.getBinding();
      if (!binding || binding.ownerId !== COMPANION_FORGET_SERVICE_OWNER_ID) {
        throw new Error("CompanionForgetService threadSummaryStore ownerId 必须为固定主人 owner");
      }
    }
    if (options.selfRevisionStore !== undefined) {
      const identity = options.selfRevisionStore.getIdentity();
      if (!identity || identity.ownerId !== COMPANION_FORGET_SERVICE_OWNER_ID) {
        throw new Error("CompanionForgetService selfRevisionStore ownerId 必须为固定主人 owner");
      }
    }
    this.recordStore = options.recordStore;
    this.coreMemoryStore = options.coreMemoryStore;
    this.threadSummaryStore = options.threadSummaryStore;
    this.selfRevisionStore = options.selfRevisionStore;
    this.summaryCandidateStore = options.summaryCandidateStore;
    this.selfSuggestionStore = options.selfSuggestionStore;
    this.auditStore = options.auditStore;
  }

  /**
   * Forget one ordinary owner-confirmed record and propagate to configured derived surfaces.
   * Never throws for expected validation, absence or storage failures; never reports partial
   * work as success.
   */
  forgetRecord(recordId: unknown, options: CompanionForgetOptions = {}): DomainResult<CompanionForgetReport> {
    if (!isForgetRecordId(recordId)) {
      return errResult("FORGET_INVALID", ERROR_MESSAGES.FORGET_INVALID, { field: "recordId" });
    }
    const parsed = parseOptions(options);
    if (!parsed.ok) {
      return errResult(parsed.code, ERROR_MESSAGES[parsed.code], { field: parsed.field });
    }
    const note = parsed.note;
    if (codePointLength(forgetReason(recordId, note)) > COMPANION_CORE_MEMORY_LIMITS.maxDecisionNoteChars) {
      return errResult("FORGET_INVALID", ERROR_MESSAGES.FORGET_INVALID, { field: "note" });
    }
    const warnings: CompanionForgetWarning[] = [];
    if (this.coreMemoryStore === undefined || this.threadSummaryStore === undefined
      || this.selfRevisionStore === undefined) {
      warnings.push(COMPANION_FORGET_DEPENDENCY_WARNING);
    }

    const sharedDb = this.sharedDatabase();
    if (sharedDb !== null) return this.runAtomic(sharedDb, recordId, note, warnings);
    return this.runSequential(recordId, note, warnings);
  }

  /**
   * The one handle all configured stores were built on, or null when they are not provably on
   * the same underlying SQLite connection (wrappers/fakes, cross-database stores).
   */
  private sharedDatabase(): SqlDatabase | null {
    const recordDb = storeDatabaseOf(this.recordStore);
    if (recordDb === undefined) return null;
    const raw = unwrapRawSqliteDb(recordDb);
    for (const store of [
      this.coreMemoryStore,
      this.threadSummaryStore,
      this.selfRevisionStore,
      this.summaryCandidateStore,
      this.selfSuggestionStore,
      this.auditStore,
    ]) {
      if (store === undefined) continue;
      const db = storeDatabaseOf(store);
      if (db === undefined || unwrapRawSqliteDb(db) !== raw) return null;
    }
    return recordDb;
  }

  /** Atomic path: all writes commit together or roll back together (one BEGIN IMMEDIATE). */
  private runAtomic(
    db: SqlDatabase,
    recordId: string,
    note: string | null,
    warnings: readonly CompanionForgetWarning[],
  ): DomainResult<CompanionForgetReport> {
    try {
      const outcome = inImmediateTx(db, () => this.execute(recordId, note, warnings));
      return okResult(this.successAudit(db, outcome));
    } catch (error) {
      if (error instanceof ForgetNotFound) {
        return errResult("FORGET_NOT_FOUND", ERROR_MESSAGES.FORGET_NOT_FOUND, { rolledBack: true });
      }
      if (error instanceof ForgetFailure) {
        const kind = error.kind ?? error.state?.kind ?? null;
        const report = kind === null ? undefined : emptyReport(recordId, kind, warnings);
        const result = errResult(error.code, ERROR_MESSAGES[error.code], failureDetail(error, report, true));
        return this.failureAudit(db, result, recordId, error.code, error.stage, true, report, 0, 0, warnings);
      }
      const result = errResult("FORGET_STORAGE_FAILED", ERROR_MESSAGES.FORGET_STORAGE_FAILED, { rolledBack: true });
      return this.failureAudit(db, result, recordId, "FORGET_STORAGE_FAILED", null, true, undefined, 0, 0, warnings);
    }
  }

  /**
   * Fallback path for non-shared/wrapped stores: same order, stop at the first failure, and
   * disclose exactly what completed (ok:false, partial, ids). No compensation is attempted.
   */
  private runSequential(
    recordId: string,
    note: string | null,
    warnings: readonly CompanionForgetWarning[],
  ): DomainResult<CompanionForgetReport> {
    try {
      return okResult(this.successAudit(null, this.execute(recordId, note, warnings)));
    } catch (error) {
      if (error instanceof ForgetNotFound) {
        return errResult("FORGET_NOT_FOUND", ERROR_MESSAGES.FORGET_NOT_FOUND, { rolledBack: false });
      }
      if (error instanceof ForgetFailure) {
        const report = error.state === null ? undefined : reportFromState(error.state, hasSideEffects(error.state));
        const result = errResult(error.code, ERROR_MESSAGES[error.code], failureDetail(error, report, false));
        return this.failureAudit(
          null, result, recordId, error.code, error.stage, false, report,
          error.state?.invalidatedSummaryCandidateCount ?? 0,
          error.state?.invalidatedSelfSuggestionCount ?? 0,
          warnings,
        );
      }
      const result = errResult("FORGET_STORAGE_FAILED", ERROR_MESSAGES.FORGET_STORAGE_FAILED, { rolledBack: false });
      return this.failureAudit(null, result, recordId, "FORGET_STORAGE_FAILED", null, false, undefined, 0, 0, warnings);
    }
  }

  /**
   * Best-effort audit for a successful forget. Runs inside the caller's shared transaction
   * (db != null) under its own SAVEPOINT: a failing audit insert is rolled back alone and the
   * forget commit continues. Never changes ok/deleted/partial; only auditId/warnings.
   */
  private successAudit(db: SqlDatabase | null, outcome: ExecuteOutcome): CompanionForgetReport {
    const report = outcome.report;
    if (this.auditStore === undefined) return report;
    const entry: CompanionForgetAuditEntry = {
      recordId: report.recordId,
      recordKind: report.kind,
      outcome: "ok",
      errorCode: null,
      stage: null,
      rolledBack: false,
      deleted: report.deleted,
      partial: report.partial,
      retiredCoreMemoryIds: report.retiredCoreMemoryIds,
      rejectedCoreMemoryProposalIds: report.rejectedCoreMemoryProposalIds,
      forgottenMessageIds: report.forgottenMessageIds,
      taintedSelfRevisionIds: report.taintedSelfRevisionIds,
      invalidatedThreads: report.invalidatedThreads,
      invalidatedSummaryCandidateCount: outcome.invalidatedSummaryCandidateCount,
      invalidatedSelfSuggestionCount: outcome.invalidatedSelfSuggestionCount,
      warnings: report.warnings,
    };
    const auditId = this.appendAuditSafely(db, entry);
    if (auditId !== null) return { ...report, auditId };
    return {
      ...report,
      auditId: null,
      warnings: [...report.warnings, COMPANION_FORGET_AUDIT_WARNING],
    };
  }

  /**
   * Best-effort audit for a failed or partial forget result. Never changes the result's
   * ok/code/message/report.partial; a missing audit adds the fixed warning and auditId null.
   */
  private failureAudit(
    db: SqlDatabase | null,
    result: DomainResult<CompanionForgetReport>,
    recordId: string,
    errorCode: string,
    stage: CompanionForgetStage | null,
    rolledBack: boolean,
    report: CompanionForgetReport | undefined,
    candidateCount: number,
    suggestionCount: number,
    warnings: readonly CompanionForgetWarning[],
  ): DomainResult<CompanionForgetReport> {
    if (this.auditStore === undefined || result.ok) return result;
    const entry: CompanionForgetAuditEntry = {
      recordId,
      recordKind: report?.kind ?? null,
      outcome: report?.partial === true ? "partial" : "failed",
      errorCode,
      stage,
      rolledBack,
      deleted: report?.deleted ?? false,
      partial: report?.partial ?? false,
      retiredCoreMemoryIds: report?.retiredCoreMemoryIds ?? [],
      rejectedCoreMemoryProposalIds: report?.rejectedCoreMemoryProposalIds ?? [],
      forgottenMessageIds: report?.forgottenMessageIds ?? [],
      taintedSelfRevisionIds: report?.taintedSelfRevisionIds ?? [],
      invalidatedThreads: report?.invalidatedThreads ?? [],
      invalidatedSummaryCandidateCount: candidateCount,
      invalidatedSelfSuggestionCount: suggestionCount,
      warnings: report?.warnings ?? warnings,
    };
    const auditId = this.appendAuditSafely(db, entry);
    const detail = (result.detail ?? {}) as Record<string, unknown>;
    if (report === undefined) {
      return auditId === null ? result : { ...result, detail: { ...detail, auditId } };
    }
    const nextReport = auditId !== null
      ? { ...report, auditId }
      : { ...report, auditId: null, warnings: [...report.warnings, COMPANION_FORGET_AUDIT_WARNING] };
    return { ...result, detail: { ...detail, report: nextReport } };
  }

  /**
   * Run one audit append in its own SAVEPOINT (named per design). Any throw/rejection rolls
   * back only this savepoint and returns null; the outer transaction keeps going.
   */
  private appendAuditSafely(db: SqlDatabase | null, entry: CompanionForgetAuditEntry): string | null {
    if (this.auditStore === undefined) return null;
    if (db === null) {
      // Non-shared sequential fallback: the forget work is already done; append in autocommit.
      try {
        const result = this.auditStore.append(entry);
        return result.ok && typeof result.data?.auditId === "string" && result.data.auditId.length > 0
          ? result.data.auditId
          : null;
      } catch {
        return null;
      }
    }
    let opened = false;
    try {
      db.exec("SAVEPOINT sf_forget_audit");
      opened = true;
      const result = this.auditStore.append(entry);
      if (!result.ok || typeof result.data?.auditId !== "string" || result.data.auditId.length === 0) {
        throw new Error("audit append rejected");
      }
      db.exec("RELEASE SAVEPOINT sf_forget_audit");
      opened = false;
      return result.data.auditId;
    } catch {
      if (opened) {
        try {
          db.exec("ROLLBACK TO SAVEPOINT sf_forget_audit");
          db.exec("RELEASE SAVEPOINT sf_forget_audit");
        } catch {
          /* a failed audit must never escape to the forget caller */
        }
      }
      return null;
    }
  }

  /**
   * Read → collect deps → retire active core → reject pending core → invalidate thread summary
   * → hard-delete the record (all versions + FTS). Throws ForgetNotFound/ForgetFailure; the
   * caller decides whether the surrounding transaction commits or rolls back.
   */
  private execute(
    recordId: string,
    note: string | null,
    warnings: readonly CompanionForgetWarning[],
  ): ExecuteOutcome {
    let record: CompanionRecord | null;
    try {
      record = this.recordStore.getRecord(recordId);
    } catch {
      throw new ForgetFailure("FORGET_STORAGE_FAILED", null, "load_record", null);
    }
    if (record === null) throw new ForgetNotFound();
    if (!record || typeof record !== "object" || !isCompanionRecordKind(record.kind)) {
      throw new ForgetFailure("FORGET_INVALID", null, "load_record", null);
    }
    const kind = record.kind;
    const state: WorkState = {
      recordId,
      kind,
      warnings: [...warnings],
      retired: [],
      rejected: [],
      forgotten: [],
      tainted: [],
      invalidated: [],
      invalidatedSummaryCandidateCount: 0,
      invalidatedSelfSuggestionCount: 0,
      deleted: false,
    };
    const sourceMessageId = typeof record.messageId === "string" && record.messageId.length > 0
      ? record.messageId
      : null;

    // 1. Collect every dependency BEFORE any write. Active entries and pending proposals are
    //    separate lifecycles; only exact `sourceRefs` membership of this record id counts.
    let activeDeps: CompanionCoreMemoryEntry[] = [];
    let pendingDeps: CompanionCoreMemoryEntry[] = [];
    if (this.coreMemoryStore !== undefined) {
      try {
        const active = this.coreMemoryStore.listActive();
        const pending = this.coreMemoryStore.listPending();
        if (!Array.isArray(active) || !Array.isArray(pending)) throw new Error("non-array");
        activeDeps = active.filter((entry) => sourceRefsInclude(entry, recordId));
        pendingDeps = pending.filter((entry) => sourceRefsInclude(entry, recordId));
      } catch {
        throw new ForgetFailure("FORGET_CORE_MEMORY_FAILED", kind, "load_core_memory", state, "LIST_FAILED");
      }
    }
    activeDeps.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    pendingDeps.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

    const threadIds: string[] = [];
    if (this.threadSummaryStore !== undefined && sourceMessageId !== null) {
      try {
        const found = this.recordStore.threadIdOfMessage(sourceMessageId);
        if (typeof found === "string" && found.length > 0 && !threadIds.includes(found)) threadIds.push(found);
      } catch {
        throw new ForgetFailure("FORGET_STORAGE_FAILED", kind, "load_thread", state, "THREAD_LOOKUP_FAILED");
      }
    }

    // H1 — an accepted summary candidate is saved as a record with messageId=null, so the
    // message→thread lookup above is empty. accepted_record_id is its only reverse pointer:
    // follow it (candidateForRecord) to the candidate's thread so the thread-level invalidation
    // and the summary-sourced self taint (H2) still happen.
    let candidateSummary: { readonly id: string; readonly version: number } | null = null;
    if (this.summaryCandidateStore !== undefined
      && typeof this.summaryCandidateStore.candidateForRecord === "function") {
      let candidate: ReturnType<CompanionSummaryCandidateStore["candidateForRecord"]>;
      try {
        candidate = this.summaryCandidateStore.candidateForRecord(recordId);
      } catch {
        throw new ForgetFailure(
          "FORGET_THREAD_SUMMARY_FAILED", kind, "load_thread", state, "CANDIDATE_LOOKUP_FAILED",
        );
      }
      if (candidate !== null && candidate !== undefined) {
        const candidateThreadId = candidate.threadId;
        if (typeof candidateThreadId === "string" && candidateThreadId.length > 0
          && !threadIds.includes(candidateThreadId)) {
          threadIds.push(candidateThreadId);
        }
        if (typeof candidate.sourceSummaryId === "string" && candidate.sourceSummaryId.length > 0
          && typeof candidate.sourceSummaryVersion === "number") {
          candidateSummary = { id: candidate.sourceSummaryId, version: candidate.sourceSummaryVersion };
        }
      }
    }

    const reason = forgetReason(recordId, note);

    // 2. Retire active core-memory entries derived from this record.
    for (const dep of activeDeps) {
      let result: unknown;
      try {
        result = this.coreMemoryStore!.retireOwnerEntry(dep.id, { reason });
      } catch {
        throw new ForgetFailure("FORGET_CORE_MEMORY_FAILED", kind, "core_retire", state, "STORE_THREW");
      }
      if (typeof result !== "object" || result === null || (result as { ok?: unknown }).ok !== true) {
        throw new ForgetFailure("FORGET_CORE_MEMORY_FAILED", kind, "core_retire", state, safeCauseCode(result));
      }
      state.retired.push(dep.id);
    }

    // 3. Reject pending proposals derived from this record.
    for (const dep of pendingDeps) {
      let result: unknown;
      try {
        result = this.coreMemoryStore!.rejectProposal(dep.id, { reason });
      } catch {
        throw new ForgetFailure("FORGET_CORE_MEMORY_FAILED", kind, "core_reject", state, "STORE_THREW");
      }
      if (typeof result !== "object" || result === null || (result as { ok?: unknown }).ok !== true) {
        throw new ForgetFailure("FORGET_CORE_MEMORY_FAILED", kind, "core_reject", state, safeCauseCode(result));
      }
      state.rejected.push(dep.id);
    }

    // 4. Conservatively stale the whole summary of the thread that owns the source message.
    //    The durable message tombstone is written first so that no later regeneration (short
    //    rebuild or rolling) can re-read the forgotten source text, even if a summary row was
    //    already missing or a reader raced this transaction.
    if (sourceMessageId !== null) {
      let marked: unknown;
      try {
        marked = this.recordStore.markMessageForgotten(sourceMessageId, {
          recordId, reason: "record_forgotten",
        });
      } catch {
        throw new ForgetFailure("FORGET_STORAGE_FAILED", kind, "message_tombstone", state, "STORE_THREW");
      }
      if (marked !== true) {
        throw new ForgetFailure("FORGET_STORAGE_FAILED", kind, "message_tombstone", state, "TOMBSTONE_FAILED");
      }
      state.forgotten.push(sourceMessageId);
    }

    // 5. Source-taint every SelfRevision whose sourceRefs names this record (ids only; the
    //    stored status is not rewritten and an active tainted revision stops being context).
    if (this.selfRevisionStore !== undefined) {
      let result: unknown;
      try {
        result = this.selfRevisionStore.taintByRecord(recordId);
      } catch {
        throw new ForgetFailure(
          "FORGET_SELF_REVISION_FAILED", kind, "self_revision_taint", state, "STORE_THREW",
        );
      }
      if (typeof result !== "object" || result === null || (result as { ok?: unknown }).ok !== true) {
        throw new ForgetFailure(
          "FORGET_SELF_REVISION_FAILED", kind, "self_revision_taint", state, safeCauseCode(result),
        );
      }
      const data = (result as { data?: { taintedRevisionIds?: unknown } }).data;
      const ids = data?.taintedRevisionIds;
      if (!Array.isArray(ids) || ids.some((entry) => typeof entry !== "string")) {
        throw new ForgetFailure(
          "FORGET_SELF_REVISION_FAILED", kind, "self_revision_taint", state, "MALFORMED_REPORT",
        );
      }
      for (const id of ids as string[]) {
        if (!state.tainted.includes(id)) state.tainted.push(id);
      }
    }

    // 6. Conservatively stale the whole summary of every affected thread (the source message's
    //    thread and, for H1, the accepted candidate's thread).
    const invalidatedSummaries: Array<{ readonly id: string; readonly version: number | null }> = [];
    if (this.threadSummaryStore !== undefined) {
      for (const threadId of threadIds) {
        let result: unknown;
        try {
          result = this.threadSummaryStore.invalidate(threadId, COMPANION_FORGET_THREAD_STALE_REASON);
        } catch {
          throw new ForgetFailure("FORGET_THREAD_SUMMARY_FAILED", kind, "thread_summary_invalidate", state, "STORE_THREW");
        }
        if (typeof result !== "object" || result === null || (result as { ok?: unknown }).ok !== true) {
          throw new ForgetFailure(
            "FORGET_THREAD_SUMMARY_FAILED", kind, "thread_summary_invalidate", state, safeCauseCode(result),
          );
        }
        const data = (result as { data?: { invalidated?: unknown; summary?: unknown } }).data;
        if (data && data.invalidated === true) {
          const summary = data.summary as { id?: unknown; version?: unknown } | null | undefined;
          state.invalidated.push({
            threadId,
            ...(summary && typeof summary.id === "string" ? { summaryId: summary.id } : {}),
            ...(summary && typeof summary.version === "number" ? { version: summary.version } : {}),
          });
          if (summary && typeof summary.id === "string") {
            invalidatedSummaries.push({
              id: summary.id,
              version: typeof summary.version === "number" ? summary.version : null,
            });
          }
        }
      }
    }

    // H2 — a SelfRevision whose sourceRefs names the invalidated thread_summary cannot be
    // reached by taintByRecord (that only compares record ids). Taint it via the summary edge,
    // exactly like a direct record ref: the revision can never be active context again.
    // H3's accepted suggestion → accepted_revision → draft is covered by the same edge.
    if (this.selfRevisionStore !== undefined
      && typeof this.selfRevisionStore.taintByThreadSummary === "function") {
      const summariesToTaint = new Map<string, number | null>();
      for (const entry of invalidatedSummaries) summariesToTaint.set(entry.id, entry.version);
      if (candidateSummary !== null && !summariesToTaint.has(candidateSummary.id)) {
        summariesToTaint.set(candidateSummary.id, candidateSummary.version);
      }
      for (const [summaryId, summaryVersion] of summariesToTaint) {
        let result: unknown;
        try {
          result = this.selfRevisionStore.taintByThreadSummary(summaryId, {
            recordId,
            ...(summaryVersion !== null ? { summaryVersion } : {}),
          });
        } catch {
          throw new ForgetFailure(
            "FORGET_SELF_REVISION_FAILED", kind, "self_revision_taint", state, "STORE_THREW",
          );
        }
        if (typeof result !== "object" || result === null || (result as { ok?: unknown }).ok !== true) {
          throw new ForgetFailure(
            "FORGET_SELF_REVISION_FAILED", kind, "self_revision_taint", state, safeCauseCode(result),
          );
        }
        const data = (result as { data?: { taintedRevisionIds?: unknown } }).data;
        const ids = data?.taintedRevisionIds;
        if (!Array.isArray(ids) || ids.some((entry) => typeof entry !== "string")) {
          throw new ForgetFailure(
            "FORGET_SELF_REVISION_FAILED", kind, "self_revision_taint", state, "MALFORMED_REPORT",
          );
        }
        for (const id of ids as string[]) {
          if (!state.tainted.includes(id)) state.tainted.push(id);
        }
      }
    }

    // 6b. Invalidate every pending summary candidate for the same thread in the same transaction.
    // Read-time reconciliation would also hide them; this durable write makes it immediate.
    if (this.summaryCandidateStore !== undefined) {
      for (const threadId of threadIds) {
        try {
          const result: unknown = this.summaryCandidateStore.invalidateByThread(threadId, "source_summary_forgotten");
          if (typeof result !== "object" || result === null || (result as { ok?: unknown }).ok !== true) {
            throw new Error("candidate invalidation failed");
          }
          const data = (result as { data?: { invalidated?: unknown } }).data;
          if (data && typeof data.invalidated === "number" && Number.isSafeInteger(data.invalidated) && data.invalidated >= 0) {
            state.invalidatedSummaryCandidateCount += data.invalidated;
          }
        } catch {
          throw new ForgetFailure("FORGET_THREAD_SUMMARY_FAILED", kind, "thread_summary_invalidate", state, "CANDIDATE_INVALIDATE_FAILED");
        }
      }
    }

    // 6c. Invalidate every pending self-revision suggestion for the same thread in the same
    // transaction. Read-time reconciliation would also hide them; this makes it immediate.
    if (this.selfSuggestionStore !== undefined) {
      for (const threadId of threadIds) {
        try {
          const result: unknown = this.selfSuggestionStore.invalidateByThread(threadId, "source_summary_forgotten");
          if (typeof result !== "object" || result === null || (result as { ok?: unknown }).ok !== true) {
            throw new Error("self suggestion invalidation failed");
          }
          const data = (result as { data?: { invalidated?: unknown } }).data;
          if (data && typeof data.invalidated === "number" && Number.isSafeInteger(data.invalidated) && data.invalidated >= 0) {
            state.invalidatedSelfSuggestionCount += data.invalidated;
          }
        } catch {
          throw new ForgetFailure("FORGET_THREAD_SUMMARY_FAILED", kind, "thread_summary_invalidate", state, "SELF_SUGGESTION_INVALIDATE_FAILED");
        }
      }
    }

    // 7. Finally hard-delete the record itself (all versions) and its FTS row.
    let deleted: unknown;
    try {
      deleted = this.recordStore.deleteRecord(recordId);
    } catch {
      throw new ForgetFailure("FORGET_RECORD_DELETE_FAILED", kind, "record_delete", state, "STORE_THREW");
    }
    if (deleted !== true) {
      throw new ForgetFailure("FORGET_RECORD_DELETE_FAILED", kind, "record_delete", state, "DELETE_RETURNED_FALSE");
    }
    state.deleted = true;
    return {
      report: reportFromState(state, false),
      invalidatedSummaryCandidateCount: state.invalidatedSummaryCandidateCount,
      invalidatedSelfSuggestionCount: state.invalidatedSelfSuggestionCount,
    };
  }
}
