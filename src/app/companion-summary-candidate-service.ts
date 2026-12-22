/**
 * Companion summary-candidate orchestration (Phase 2 P2, episodic summary growth).
 *
 * Owner-manual only: `extract` is called by one explicit owner click, performs at most ONE model
 * call (the injected bounded generator), and only ever writes pending candidates to the side
 * table. There is no timer, scheduler hook, retry or automatic path. Candidates never enter the
 * model context, recall FTS, pending-proposal inbox or any permission surface.
 *
 * Review: `review` is the only place an ordinary record is created. Accept and the candidate
 * update run in ONE `BEGIN IMMEDIATE`; the record is produced by the existing
 * `CompanionStore.saveRecord({kind,text,messageId:null})`, and `accepted_record_id` points at
 * it. A source summary that is no longer the usable active summary (same id + version) turns a
 * pending candidate invalid (four fixed reasons) before any record is written.
 */
import {
  COMPANION_SUMMARY_CANDIDATE_LIMITS as LIMITS,
  CompanionSummaryCandidateError,
  canonicalSummaryCandidateText,
  normalizeSummaryCandidateText,
  summaryCandidateDedupeKey,
  type CompanionSummaryCandidateInvalidReason,
  type CompanionSummaryCandidateKind,
  type CompanionSummaryCandidateView,
} from "../domain/companion-summary-candidate.ts";
import type { CompanionRecord } from "../domain/companion.ts";
import { errResult, okResult, type DomainResult } from "../domain/types.ts";
import type { CompanionStore } from "../storage/companion-store.ts";
import type { CompanionSummaryCandidateStore } from "../storage/companion-summary-candidate-store.ts";
import type { CompanionThreadSummaryStore } from "../storage/companion-thread-summary-store.ts";
import type { CompanionThreadSummaryActive } from "../domain/companion-thread-summary.ts";
import type { CompanionModelCallSourceKind } from "../domain/companion-model-call-audit.ts";
import { CompanionSummaryCandidateGenerationError } from "./companion-summary-candidate-generator.ts";

export interface CompanionSummaryCandidateGenerateInput {
  readonly summaryText: string;
  readonly sourceSummaryId: string;
  readonly sourceSummaryVersion: number;
}

export interface CompanionSummaryCandidateGenerateContext {
  readonly signal?: AbortSignal;
  /** Host-internal call source for the audit ledger; never from a route body. */
  readonly sourceKind?: CompanionModelCallSourceKind;
  readonly sourceId?: string | null;
  readonly threadId?: string;
}

export interface CompanionSummaryCandidateGenerateOutput {
  readonly text: string;
}

export interface CompanionSummaryCandidateServiceOptions {
  readonly candidateStore: CompanionSummaryCandidateStore;
  readonly summaryStore: Pick<CompanionThreadSummaryStore, "getActive" | "listHistory">;
  readonly companionStore: Pick<CompanionStore, "getThread" | "saveRecord" | "getRecord">;
  readonly generate: (
    input: CompanionSummaryCandidateGenerateInput,
    context?: CompanionSummaryCandidateGenerateContext,
  ) => Promise<CompanionSummaryCandidateGenerateOutput>;
  readonly now?: () => string;
}

export interface CompanionSummaryCandidateListResult {
  readonly threadId: string;
  readonly pendingCount: number;
  readonly items: readonly CompanionSummaryCandidateView[];
}

export interface CompanionSummaryCandidateExtractResult {
  readonly created: number;
  readonly duplicatesSkipped: number;
  readonly items: readonly CompanionSummaryCandidateView[];
  /** Set only when another extract for the same thread is still running (0 model calls). */
  readonly skipped?: "busy";
}

export type CompanionSummaryCandidateReviewResult =
  | { readonly decision: "accepted"; readonly candidateId: string; readonly record: CompanionRecord | null }
  | { readonly decision: "rejected"; readonly candidateId: string; readonly reviewedAt: string };

export interface CompanionSummaryCandidateExtractOptions {
  readonly signal?: AbortSignal;
}

export interface CompanionSummaryCandidateListOptions {
  readonly limit?: number;
}

export type ParsedCandidate = { readonly kind: CompanionSummaryCandidateKind; readonly text: string };

export type CompanionSummaryCandidateParseResult =
  | { readonly ok: true; readonly candidates: readonly ParsedCandidate[] }
  | { readonly ok: false };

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

function isAbortSignalLike(value: unknown): value is AbortSignal {
  if (typeof value !== "object" || value === null) return false;
  const signal = value as Partial<AbortSignal>;
  return typeof signal.aborted === "boolean"
    && typeof signal.addEventListener === "function"
    && typeof signal.removeEventListener === "function";
}

function isCanonicalId(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= LIMITS.idMaxChars
    && value.trim() === value && value.isWellFormed()
    && !/[\u0000-\u0020\u007F-\u009F\u061C\u200B-\u200F\u2028\u2029\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/u.test(value);
}

function fail<T = never>(
  code: string,
  detail?: Readonly<Record<string, unknown>>,
): DomainResult<T> {
  return errResult<T>(code as never, "", detail);
}

/**
 * Strict, all-or-nothing parser for one model reply. No markdown stripping, no JSON extraction
 * from prose: the entire reply must be one plain object whose ONLY key is `candidates` (0..3),
 * every item only `kind` and `text` (kind whitelist; text trimmed 1..200 code points, no unsafe
 * control/bidi/zero-width, no newline). Any violation rejects the whole reply.
 */
export function parseCompanionSummaryCandidateOutput(raw: unknown): CompanionSummaryCandidateParseResult {
  if (typeof raw !== "string" || !raw.isWellFormed()) return { ok: false };
  const text = raw.trim();
  if (text.length === 0 || codePointLength(text) > LIMITS.maxOutputChars) return { ok: false };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false };
  }
  if (!isPlainRecord(parsed)) return { ok: false };
  if (Object.keys(parsed).length !== 1 || !Object.prototype.hasOwnProperty.call(parsed, "candidates")) {
    return { ok: false };
  }
  const rawCandidates = parsed.candidates;
  if (!Array.isArray(rawCandidates) || rawCandidates.length > LIMITS.maxCandidates) return { ok: false };
  const candidates: ParsedCandidate[] = [];
  for (const item of rawCandidates) {
    if (!isPlainRecord(item)) return { ok: false };
    const keys = Object.keys(item);
    if (keys.length !== 2 || !keys.includes("kind") || !keys.includes("text")) return { ok: false };
    const kind = item.kind;
    if (kind !== "memory" && kind !== "reflection") return { ok: false };
    const candidateText = canonicalSummaryCandidateText(item.text);
    if (candidateText === null) return { ok: false };
    candidates.push({ kind, text: candidateText });
  }
  return { ok: true, candidates };
}

function invalidReasonFromStaleReason(reason: string | null): CompanionSummaryCandidateInvalidReason {
  switch (reason) {
    case "thread_advanced":
    case "range_mismatch":
    case "corrupt":
      return "source_summary_stale";
    case "source_forgotten":
      return "source_summary_forgotten";
    case "thread_missing":
    case "empty_thread":
    case "source_missing":
      return "source_summary_missing";
    default:
      return "source_summary_stale";
  }
}

function invalidReasonFromActive(
  active: CompanionThreadSummaryActive,
  latestStaleReason: string | null = null,
): CompanionSummaryCandidateInvalidReason {
  if (active.summary) return "source_summary_superseded";
  if (active.staleReason) return invalidReasonFromStaleReason(active.staleReason);
  if (latestStaleReason) return invalidReasonFromStaleReason(latestStaleReason);
  return "source_summary_missing";
}

export class CompanionSummaryCandidateService {
  private readonly candidateStore: CompanionSummaryCandidateStore;
  private readonly summaryStore: Pick<CompanionThreadSummaryStore, "getActive" | "listHistory">;
  private readonly companionStore: Pick<CompanionStore, "getThread" | "saveRecord" | "getRecord">;
  private readonly generate: CompanionSummaryCandidateServiceOptions["generate"];
  private readonly now: () => string;
  private readonly inFlight = new Set<string>();

  constructor(options: CompanionSummaryCandidateServiceOptions) {
    if (!isPlainRecord(options)) throw new Error("CompanionSummaryCandidateService options 缺失");
    if (!options.candidateStore || typeof options.candidateStore !== "object") {
      throw new Error("CompanionSummaryCandidateService 需要 candidateStore");
    }
    if (!options.summaryStore || typeof options.summaryStore.getActive !== "function") {
      throw new Error("CompanionSummaryCandidateService 需要 summaryStore");
    }
    if (typeof options.companionStore?.getThread !== "function"
      || typeof options.companionStore?.saveRecord !== "function"
      || typeof options.companionStore?.getRecord !== "function") {
      throw new Error("CompanionSummaryCandidateService 需要 companionStore");
    }
    if (typeof options.generate !== "function") {
      throw new Error("CompanionSummaryCandidateService 需要 generate");
    }
    this.candidateStore = options.candidateStore;
    this.summaryStore = options.summaryStore;
    this.companionStore = options.companionStore;
    this.generate = options.generate;
    this.now = options.now ?? (() => new Date().toISOString());
  }

  /**
   * Owner-facing list: reconcile pending candidates against the current usable summary, then
   * return only still-pending items (proposed_at DESC, id ASC) plus the total pending count.
   */
  listCandidates(
    threadId: string,
    options: CompanionSummaryCandidateListOptions = {},
  ): DomainResult<CompanionSummaryCandidateListResult> {
    if (!isCanonicalId(threadId)) return errResult("CANDIDATE_INVALID", "候选请求无效。", { field: "threadId" });
    if (!isPlainRecord(options)) return errResult("CANDIDATE_INVALID", "候选请求无效。", { field: "limit" });
    for (const key of Object.keys(options)) {
      if (key !== "limit") return errResult("CANDIDATE_INVALID", "候选请求无效。", { field: key });
    }
    const rawLimit: unknown = (options as { readonly limit?: unknown }).limit;
    const limit = rawLimit === undefined ? LIMITS.defaultPageSize : rawLimit;
    if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > LIMITS.maxPageSize) {
      return errResult("CANDIDATE_INVALID", "候选请求无效。", { field: "limit" });
    }
    try {
      if (!this.companionStore.getThread(threadId)) {
        return errResult("CANDIDATE_THREAD_NOT_FOUND", "对话不存在或已被移除。");
      }
      this.reconcileThread(threadId);
      return okResult({
        threadId,
        pendingCount: this.candidateStore.countPending(threadId),
        items: this.candidateStore.listPending(threadId, limit),
      });
    } catch {
      return errResult("CANDIDATE_STORAGE_FAILED", "候选读取或保存失败，未保存任何候选。");
    }
  }

  /**
   * Write pending candidates for one active summary. At most one generator call, per-thread
   * single-flight, re-reads `getActive` both after the await and inside the write transaction.
   */
  async extract(
    threadId: string,
    options: CompanionSummaryCandidateExtractOptions = {},
  ): Promise<DomainResult<CompanionSummaryCandidateExtractResult>> {
    if (!isCanonicalId(threadId)) return errResult("CANDIDATE_INVALID", "候选请求无效。", { field: "threadId" });
    if (!isPlainRecord(options)) return errResult("CANDIDATE_INVALID", "候选请求无效。");
    for (const key of Object.keys(options)) {
      if (key !== "signal") return errResult("CANDIDATE_INVALID", "候选请求无效。", { field: key });
    }
    if (options.signal !== undefined && !isAbortSignalLike(options.signal)) {
      return errResult("CANDIDATE_INVALID", "候选请求无效。", { field: "signal" });
    }
    if (this.inFlight.has(threadId)) {
      return okResult({ created: 0, duplicatesSkipped: 0, items: [], skipped: "busy" });
    }
    this.inFlight.add(threadId);
    try {
      return await this.extractLocked(threadId, options.signal);
    } catch {
      return errResult("CANDIDATE_STORAGE_FAILED", "候选读取或保存失败，未保存任何候选。");
    } finally {
      this.inFlight.delete(threadId);
    }
  }

  private async extractLocked(
    threadId: string,
    signal: AbortSignal | undefined,
  ): Promise<DomainResult<CompanionSummaryCandidateExtractResult>> {
    if (signal?.aborted) return errResult("CANDIDATE_SOURCE_STALE", "摘要已变化，本次候选已丢弃。");
    if (!this.companionStore.getThread(threadId)) {
      return errResult("CANDIDATE_THREAD_NOT_FOUND", "对话不存在或已被移除。");
    }
    const active = this.summaryStore.getActive(threadId);
    if (!active.summary) {
      return errResult("CANDIDATE_SOURCE_UNAVAILABLE", "当前没有可用的对话摘要，不能提取候选。");
    }
    const snapshot = active.summary;
    let generated: unknown;
    try {
      generated = await this.generate({
        summaryText: snapshot.text,
        sourceSummaryId: snapshot.id,
        sourceSummaryVersion: snapshot.version,
      }, {
        threadId,
        sourceKind: "candidate_extract",
        sourceId: snapshot.id,
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      if (error instanceof CompanionSummaryCandidateGenerationError) {
        if (error.code === "CANDIDATE_MODEL_UNAVAILABLE") {
          return errResult("CANDIDATE_MODEL_UNAVAILABLE", "当前没有可用的对话模型，未提取候选。");
        }
        if (error.code === "CANDIDATE_GENERATION_INVALID") {
          return errResult("CANDIDATE_GENERATION_INVALID", "候选生成结果格式无效，未保存任何候选。");
        }
      }
      return errResult("CANDIDATE_GENERATION_FAILED", "候选提取失败，未保存任何候选。");
    }
    if (signal?.aborted) return errResult("CANDIDATE_SOURCE_STALE", "摘要已变化，本次候选已丢弃。");
    const after = this.summaryStore.getActive(threadId);
    if (!after.summary || after.summary.id !== snapshot.id || after.summary.version !== snapshot.version) {
      return errResult("CANDIDATE_SOURCE_STALE", "摘要已变化，本次候选已丢弃。");
    }
    let raw: unknown;
    if (typeof generated === "string") raw = generated;
    else if (isPlainRecord(generated) && typeof generated.text === "string") raw = generated.text;
    else return errResult("CANDIDATE_GENERATION_INVALID", "候选生成结果格式无效，未保存任何候选。");
    const parsed = parseCompanionSummaryCandidateOutput(raw);
    if (!parsed.ok) {
      return errResult("CANDIDATE_GENERATION_INVALID", "候选生成结果格式无效，未保存任何候选。");
    }

    // Same-reply dedupe first (normalized text), then the store's cross-generation dedupe.
    const seen = new Set<string>();
    const candidates: ParsedCandidate[] = [];
    let duplicatesSkipped = 0;
    for (const candidate of parsed.candidates) {
      const key = summaryCandidateDedupeKey(candidate.text);
      if (seen.has(key)) {
        duplicatesSkipped += 1;
        continue;
      }
      seen.add(key);
      candidates.push(candidate);
    }
    if (!Number.isFinite(Date.parse(this.now()))) {
      return errResult("CANDIDATE_STORAGE_FAILED", "候选读取或保存失败，未保存任何候选。");
    }
    const now = this.now();
    let outcome: { stale: true } | { stale: false; created: number; skipped: number; ids: string[] };
    try {
      outcome = this.candidateStore.runInTransaction(() => {
        const again = this.summaryStore.getActive(threadId);
        if (!again.summary || again.summary.id !== snapshot.id || again.summary.version !== snapshot.version) {
          return { stale: true as const };
        }
        let created = 0;
        let skipped = duplicatesSkipped;
        const ids: string[] = [];
        for (const candidate of candidates) {
          const inserted = this.candidateStore.insertPending({
            threadId,
            sourceSummaryId: snapshot.id,
            sourceSummaryVersion: snapshot.version,
            kind: candidate.kind,
            text: candidate.text,
            proposedAt: now,
          });
          if (!inserted.ok) throw new CompanionSummaryCandidateError(inserted.code as never, inserted.message);
          if (inserted.data.inserted && inserted.data.candidate) {
            created += 1;
            ids.push(inserted.data.candidate.id);
          } else {
            skipped += 1;
          }
        }
        return { stale: false as const, created, skipped, ids };
      });
    } catch {
      return errResult("CANDIDATE_STORAGE_FAILED", "候选读取或保存失败，未保存任何候选。");
    }
    if (outcome.stale) return errResult("CANDIDATE_SOURCE_STALE", "摘要已变化，本次候选已丢弃。");
    const items: CompanionSummaryCandidateView[] = [];
    for (const id of outcome.ids) {
      const view = this.candidateStore.getView(id);
      if (view) items.push(view);
    }
    return okResult({ created: outcome.created, duplicatesSkipped: outcome.skipped, items });
  }

  /**
   * Reconcile a thread's pending candidates with the current usable summary. Every pending row
   * whose source is no longer exactly the active id+version is marked invalid (terminal).
   */
  reconcileThread(threadId: string): { readonly invalidated: number } {
    const active = this.summaryStore.getActive(threadId);
    const latest = active.summary ? null : (this.summaryStore.listHistory(threadId, { limit: 1 })[0] ?? null);
    const latestStaleReason = latest?.staleReason ?? null;
    const pending = this.candidateStore.listPendingCandidates(threadId);
    let invalidated = 0;
    for (const candidate of pending) {
      if (active.summary && active.summary.id === candidate.sourceSummaryId
        && active.summary.version === candidate.sourceSummaryVersion) continue;
      const reason = invalidReasonFromActive(active, latestStaleReason);
      if (this.candidateStore.markInvalid(candidate.id, reason, this.now())) invalidated += 1;
    }
    return { invalidated };
  }

  /**
   * Owner review decision: accept creates exactly one ordinary record in the same transaction
   * (via CompanionStore.saveRecord) and points accepted_record_id at it; reject is permanent.
   * Same decision replays idempotently; a decided candidate never changes again.
   */
  review(candidateId: string, decision: string): DomainResult<CompanionSummaryCandidateReviewResult> {
    if (!isCanonicalId(candidateId)) return errResult("CANDIDATE_INVALID", "候选请求无效。", { field: "candidateId" });
    if (decision !== "accept" && decision !== "reject") {
      return errResult("CANDIDATE_INVALID", "候选请求无效。", { field: "decision" });
    }
    let first;
    try {
      first = this.candidateStore.getCandidate(candidateId);
    } catch {
      return errResult("CANDIDATE_STORAGE_FAILED", "候选读取或保存失败，未保存任何候选。");
    }
    if (!first) return errResult("CANDIDATE_NOT_FOUND", "候选不存在或已被处理。");
    if (first.reviewStatus !== "pending") {
      return this.decidedResult(first, decision);
    }

    let outcome: { readonly kind: "accepted"; readonly record: CompanionRecord | null }
      | { readonly kind: "rejected"; readonly reviewedAt: string }
      | { readonly kind: "invalid"; readonly reason: CompanionSummaryCandidateInvalidReason }
      | { readonly kind: "conflict" }
      | { readonly kind: "not_found" }
      | { readonly kind: "changed" };
    try {
      outcome = this.candidateStore.runInTransaction(() => {
        const current = this.candidateStore.getCandidate(candidateId);
        if (!current) return { kind: "not_found" as const };
        if (current.reviewStatus !== "pending") return { kind: "changed" as const };
        const active = this.summaryStore.getActive(current.threadId);
        if (!active.summary || active.summary.id !== current.sourceSummaryId
          || active.summary.version !== current.sourceSummaryVersion) {
          const latest = active.summary
            ? null
            : (this.summaryStore.listHistory(current.threadId, { limit: 1 })[0] ?? null);
          const reason = invalidReasonFromActive(active, latest?.staleReason ?? null);
          this.candidateStore.markInvalid(current.id, reason, this.now());
          return { kind: "invalid" as const, reason };
        }
        if (decision === "reject") {
          const at = this.now();
          this.candidateStore.markRejected(current.id, at);
          return { kind: "rejected" as const, reviewedAt: at };
        }
        if (this.candidateStore.hasCurrentRecordText(current.text)) return { kind: "conflict" as const };
        let record: CompanionRecord;
        try {
          record = this.companionStore.saveRecord({
            kind: current.kind,
            text: current.text,
            messageId: null,
          });
        } catch {
          return { kind: "conflict" as const };
        }
        if (!this.candidateStore.markAccepted(current.id, record.id, this.now())) {
          throw new Error("candidate accept state changed");
        }
        return { kind: "accepted" as const, record };
      });
    } catch {
      return errResult("CANDIDATE_STORAGE_FAILED", "候选读取或保存失败，未保存任何候选。");
    }
    switch (outcome.kind) {
      case "accepted":
        return okResult({ decision: "accepted", candidateId, record: outcome.record });
      case "rejected":
        return okResult({ decision: "rejected", candidateId, reviewedAt: outcome.reviewedAt });
      case "invalid":
        return errResult("CANDIDATE_INVALID", "候选请求无效。", { reason: outcome.reason });
      case "conflict":
        return errResult("CANDIDATE_CONFLICT", "候选状态已变化，请刷新后重试。");
      case "not_found":
        return errResult("CANDIDATE_NOT_FOUND", "候选不存在或已被处理。");
      default:
        return errResult("CANDIDATE_INVALID", "候选请求无效。", { reason: "changed" });
    }
  }

  /** Convenience alias used by route/tests: same as review(). */
  reviewCandidate(candidateId: string, decision: string): DomainResult<CompanionSummaryCandidateReviewResult> {
    return this.review(candidateId, decision);
  }

  private decidedResult(
    candidate: { readonly reviewStatus: string; readonly reviewStatusText?: never; readonly reviewedAt: string | null; readonly acceptedRecordId: string | null; readonly id: string },
    decision: string,
  ): DomainResult<CompanionSummaryCandidateReviewResult> {
    if (candidate.reviewStatus === "accepted" && decision === "accept") {
      const record = candidate.acceptedRecordId ? this.companionStore.getRecord(candidate.acceptedRecordId) : null;
      return okResult({ decision: "accepted", candidateId: candidate.id, record });
    }
    if (candidate.reviewStatus === "rejected" && decision === "reject") {
      return okResult({ decision: "rejected", candidateId: candidate.id, reviewedAt: candidate.reviewedAt ?? "" });
    }
    return errResult("CANDIDATE_INVALID", "候选请求无效。", { reason: "already_decided" });
  }
}
