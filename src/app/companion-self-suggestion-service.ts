/**
 * Companion self-revision suggestion orchestration (Phase 2 P2, self growth).
 *
 * Owner-manual only: `extract` is called by one explicit owner click, performs at most ONE model
 * call (the injected bounded generator), and only ever writes pending suggestions to the side
 * table. There is no timer, scheduler hook, retry or automatic path. Suggestions never enter
 * the model context, recall FTS, pending-proposal inbox or any permission surface.
 *
 * Review: `review` is the only place an owner draft is created. Accept and the suggestion update
 * run in ONE `BEGIN IMMEDIATE`; the draft is produced by the existing
 * `CompanionSelfStore.createOwnerRevision({activate:false})` (status `draft`, authorKind owner),
 * and `accepted_revision_id` points at it. Accept NEVER activates: no capability is issued or
 * consumed, and the active self is unchanged. A source summary or active self that is no longer
 * the same as the generation baseline turns a pending suggestion invalid before anything is
 * written.
 */
import {
  COMPANION_SELF_SUGGESTION_LIMITS as LIMITS,
  CompanionSelfSuggestionError,
  canonicalSelfSuggestionContent,
  canonicalSelfSuggestionReason,
  companionSelfContentEquals,
  selfSuggestionDedupeKey,
  type CompanionSelfSuggestionInvalidReason,
  type CompanionSelfSuggestionView,
} from "../domain/companion-self-suggestion.ts";
import type { CompanionSelfContent, CompanionSelfRevision } from "../domain/companion-self.ts";
import type { CompanionThreadSummaryActive } from "../domain/companion-thread-summary.ts";
import type { CompanionModelCallSourceKind } from "../domain/companion-model-call-audit.ts";
import { errResult, okResult, type DomainResult } from "../domain/types.ts";
import type { CompanionStore } from "../storage/companion-store.ts";
import type { CompanionSelfStore } from "../storage/companion-self-store.ts";
import type { CompanionSelfSuggestionStore } from "../storage/companion-self-suggestion-store.ts";
import type { CompanionThreadSummaryStore } from "../storage/companion-thread-summary-store.ts";
import { CompanionSelfSuggestionGenerationError } from "./companion-self-suggestion-generator.ts";

export interface CompanionSelfSuggestionGenerateInput {
  readonly summaryText: string;
  readonly sourceSummaryId: string;
  readonly sourceSummaryVersion: number;
  readonly currentSelf: CompanionSelfContent;
  readonly baseActiveRevisionId: string | null;
  readonly baseActiveRevisionVersion: number | null;
}

export interface CompanionSelfSuggestionGenerateContext {
  readonly signal?: AbortSignal;
  /** Host-internal call source for the audit ledger; never from a route body. */
  readonly sourceKind?: CompanionModelCallSourceKind;
  readonly sourceId?: string | null;
  readonly threadId?: string;
}

export interface CompanionSelfSuggestionGenerateOutput {
  readonly text: string;
}

export interface CompanionSelfSuggestionServiceOptions {
  readonly suggestionStore: CompanionSelfSuggestionStore;
  readonly summaryStore: Pick<CompanionThreadSummaryStore, "getActive" | "listHistory">;
  readonly selfStore: Pick<
    CompanionSelfStore,
    "getActive" | "getHeadRevision" | "createOwnerRevision" | "getRevision" | "effectiveForContext" | "getIdentity"
  >;
  readonly companionStore: Pick<CompanionStore, "getThread">;
  readonly generate: (
    input: CompanionSelfSuggestionGenerateInput,
    context?: CompanionSelfSuggestionGenerateContext,
  ) => Promise<CompanionSelfSuggestionGenerateOutput>;
  readonly now?: () => string;
}

export interface CompanionSelfSuggestionListResult {
  readonly pendingCount: number;
  readonly items: readonly CompanionSelfSuggestionView[];
}

export interface CompanionSelfSuggestionExtractResult {
  readonly created: number;
  readonly duplicatesSkipped: number;
  readonly items: readonly CompanionSelfSuggestionView[];
  /** Set only when another extract for the same thread is still running (0 model calls). */
  readonly skipped?: "busy";
}

export type CompanionSelfSuggestionReviewResult =
  | {
    readonly decision: "accepted";
    readonly suggestionId: string;
    readonly acceptedRevisionId: string;
    readonly revision: CompanionSelfRevision;
  }
  | { readonly decision: "dismissed"; readonly suggestionId: string; readonly reviewedAt: string };

export interface CompanionSelfSuggestionExtractOptions {
  readonly signal?: AbortSignal;
}

export interface CompanionSelfSuggestionListOptions {
  readonly limit?: number;
}

export interface ParsedSelfSuggestion {
  readonly content: CompanionSelfContent;
  readonly reason: string;
}

export type CompanionSelfSuggestionParseResult =
  | { readonly ok: true; readonly candidates: readonly ParsedSelfSuggestion[] }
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

function contentOf(revision: CompanionSelfRevision): CompanionSelfContent {
  return {
    expression: revision.expression,
    personality: revision.personality,
    workPrinciples: revision.workPrinciples,
    relationshipBoundaries: revision.relationshipBoundaries,
  };
}

/**
 * Strict, all-or-nothing parser for one model reply. No markdown stripping, no JSON extraction
 * from prose: the entire reply must be one plain object whose ONLY key is `candidates` (0..1),
 * every item only `content` and `reason`, content only the four self fields (non-empty after
 * trim, per-field limits, total ≤4000, no unsafe control/bidi/zero-width/newline), reason 1..200
 * code points and also single-line. Any violation rejects the whole reply.
 */
export function parseCompanionSelfSuggestionOutput(raw: unknown): CompanionSelfSuggestionParseResult {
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
  const candidates: ParsedSelfSuggestion[] = [];
  for (const item of rawCandidates) {
    if (!isPlainRecord(item)) return { ok: false };
    const keys = Object.keys(item);
    if (keys.length !== 2 || !keys.includes("content") || !keys.includes("reason")) return { ok: false };
    const content = canonicalSelfSuggestionContent(item.content);
    if (content === null) return { ok: false };
    const reason = canonicalSelfSuggestionReason(item.reason);
    if (reason === null) return { ok: false };
    candidates.push({ content, reason });
  }
  return { ok: true, candidates };
}

function invalidReasonFromStaleReason(reason: string | null): CompanionSelfSuggestionInvalidReason {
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
): CompanionSelfSuggestionInvalidReason {
  if (active.summary) return "source_summary_superseded";
  if (active.staleReason) return invalidReasonFromStaleReason(active.staleReason);
  if (latestStaleReason) return invalidReasonFromStaleReason(latestStaleReason);
  return "source_summary_missing";
}

interface SuggestionBaseline {
  readonly sourceThreadId: string;
  readonly sourceSummaryId: string;
  readonly sourceSummaryVersion: number;
  readonly baseActiveRevisionId: string | null;
  readonly baseActiveRevisionVersion: number | null;
}

export class CompanionSelfSuggestionService {
  private readonly suggestionStore: CompanionSelfSuggestionStore;
  private readonly summaryStore: Pick<CompanionThreadSummaryStore, "getActive" | "listHistory">;
  private readonly selfStore: CompanionSelfSuggestionServiceOptions["selfStore"];
  private readonly companionStore: Pick<CompanionStore, "getThread">;
  private readonly generate: CompanionSelfSuggestionServiceOptions["generate"];
  private readonly now: () => string;
  private readonly inFlight = new Set<string>();

  constructor(options: CompanionSelfSuggestionServiceOptions) {
    if (!isPlainRecord(options)) throw new Error("CompanionSelfSuggestionService options 缺失");
    if (!options.suggestionStore || typeof options.suggestionStore !== "object") {
      throw new Error("CompanionSelfSuggestionService 需要 suggestionStore");
    }
    if (!options.summaryStore || typeof options.summaryStore.getActive !== "function") {
      throw new Error("CompanionSelfSuggestionService 需要 summaryStore");
    }
    if (!options.selfStore || typeof options.selfStore.getActive !== "function"
      || typeof options.selfStore.getHeadRevision !== "function"
      || typeof options.selfStore.createOwnerRevision !== "function"
      || typeof options.selfStore.getRevision !== "function"
      || typeof options.selfStore.effectiveForContext !== "function"
      || typeof options.selfStore.getIdentity !== "function") {
      throw new Error("CompanionSelfSuggestionService 需要 selfStore");
    }
    if (!options.companionStore || typeof options.companionStore.getThread !== "function") {
      throw new Error("CompanionSelfSuggestionService 需要 companionStore");
    }
    if (typeof options.generate !== "function") {
      throw new Error("CompanionSelfSuggestionService 需要 generate");
    }
    this.suggestionStore = options.suggestionStore;
    this.summaryStore = options.summaryStore;
    this.selfStore = options.selfStore;
    this.companionStore = options.companionStore;
    this.generate = options.generate;
    this.now = options.now ?? (() => new Date().toISOString());
  }

  /**
   * Owner-facing global list: reconcile every pending suggestion against its source summary
   * and active self, then return only still-pending views (proposed_at DESC, id ASC) plus the
   * total pending count. No thread filter: v1's only list is the 「她的自我」 candidate block.
   */
  listSuggestions(options: CompanionSelfSuggestionListOptions = {}): DomainResult<CompanionSelfSuggestionListResult> {
    if (!isPlainRecord(options)) return errResult("SELF_SUGGESTION_INVALID", "自我修订候选请求无效。", { field: "limit" });
    for (const key of Object.keys(options)) {
      if (key !== "limit") return errResult("SELF_SUGGESTION_INVALID", "自我修订候选请求无效。", { field: key });
    }
    const rawLimit: unknown = (options as { readonly limit?: unknown }).limit;
    const limit = rawLimit === undefined ? LIMITS.defaultPageSize : rawLimit;
    if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > LIMITS.maxPageSize) {
      return errResult("SELF_SUGGESTION_INVALID", "自我修订候选请求无效。", { field: "limit" });
    }
    try {
      this.reconcileAll();
      return okResult({
        pendingCount: this.suggestionStore.countPending(),
        items: this.suggestionStore.listPending(limit),
      });
    } catch {
      return errResult("SELF_SUGGESTION_STORAGE_FAILED", "自我修订候选读取或保存失败，未保存任何候选。");
    }
  }

  /**
   * Write pending suggestions for one active summary. At most one generator call, per-thread
   * single-flight, re-reads the active summary and the active self both after the await and
   * inside the write transaction.
   */
  async extract(
    threadId: string,
    options: CompanionSelfSuggestionExtractOptions = {},
  ): Promise<DomainResult<CompanionSelfSuggestionExtractResult>> {
    if (!isCanonicalId(threadId)) return errResult("SELF_SUGGESTION_INVALID", "自我修订候选请求无效。", { field: "threadId" });
    if (!isPlainRecord(options)) return errResult("SELF_SUGGESTION_INVALID", "自我修订候选请求无效。");
    for (const key of Object.keys(options)) {
      if (key !== "signal") return errResult("SELF_SUGGESTION_INVALID", "自我修订候选请求无效。", { field: key });
    }
    if (options.signal !== undefined && !isAbortSignalLike(options.signal)) {
      return errResult("SELF_SUGGESTION_INVALID", "自我修订候选请求无效。", { field: "signal" });
    }
    if (this.inFlight.has(threadId)) {
      return okResult({ created: 0, duplicatesSkipped: 0, items: [], skipped: "busy" });
    }
    this.inFlight.add(threadId);
    try {
      return await this.extractLocked(threadId, options.signal);
    } catch {
      return errResult("SELF_SUGGESTION_STORAGE_FAILED", "自我修订候选读取或保存失败，未保存任何候选。");
    } finally {
      this.inFlight.delete(threadId);
    }
  }

  private async extractLocked(
    threadId: string,
    signal: AbortSignal | undefined,
  ): Promise<DomainResult<CompanionSelfSuggestionExtractResult>> {
    if (signal?.aborted) return errResult("SELF_SUGGESTION_SOURCE_STALE", "摘要已变化，本次自我修订候选已丢弃。");
    if (!this.companionStore.getThread(threadId)) {
      return errResult("SELF_SUGGESTION_THREAD_NOT_FOUND", "对话不存在或已被移除。");
    }
    const active = this.summaryStore.getActive(threadId);
    if (!active.summary) {
      return errResult("SELF_SUGGESTION_SOURCE_UNAVAILABLE", "当前没有可用的对话摘要，不能提取自我修订候选。");
    }
    const snapshot = active.summary;
    const activeSelf = this.selfStore.getActive();
    const baseActiveRevisionId = activeSelf ? activeSelf.id : null;
    const baseActiveRevisionVersion = activeSelf ? activeSelf.version : null;
    const currentSelf = activeSelf ? contentOf(activeSelf) : this.selfStore.effectiveForContext().content;

    let generated: unknown;
    try {
      generated = await this.generate({
        summaryText: snapshot.text,
        sourceSummaryId: snapshot.id,
        sourceSummaryVersion: snapshot.version,
        currentSelf,
        baseActiveRevisionId,
        baseActiveRevisionVersion,
      }, {
        threadId,
        sourceKind: "self_suggest",
        sourceId: snapshot.id,
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      if (error instanceof CompanionSelfSuggestionGenerationError) {
        if (error.code === "SELF_SUGGESTION_MODEL_UNAVAILABLE") {
          return errResult("SELF_SUGGESTION_MODEL_UNAVAILABLE", "当前没有可用的对话模型，未提取自我修订候选。");
        }
        if (error.code === "SELF_SUGGESTION_GENERATION_INVALID") {
          return errResult("SELF_SUGGESTION_GENERATION_INVALID", "自我修订候选生成结果格式无效，未保存任何候选。");
        }
      }
      return errResult("SELF_SUGGESTION_GENERATION_FAILED", "自我修订候选提取失败，未保存任何候选。");
    }
    if (signal?.aborted) return errResult("SELF_SUGGESTION_SOURCE_STALE", "摘要已变化，本次自我修订候选已丢弃。");
    if (!this.sameSummaryBaseline(threadId, snapshot.id, snapshot.version)
      || !this.sameSelfBaseline(baseActiveRevisionId, baseActiveRevisionVersion)) {
      return errResult("SELF_SUGGESTION_SOURCE_STALE", "摘要已变化，本次自我修订候选已丢弃。");
    }
    let raw: unknown;
    if (typeof generated === "string") raw = generated;
    else if (isPlainRecord(generated) && typeof generated.text === "string") raw = generated.text;
    else return errResult("SELF_SUGGESTION_GENERATION_INVALID", "自我修订候选生成结果格式无效，未保存任何候选。");
    const parsed = parseCompanionSelfSuggestionOutput(raw);
    if (!parsed.ok) {
      return errResult("SELF_SUGGESTION_GENERATION_INVALID", "自我修订候选生成结果格式无效，未保存任何候选。");
    }

    // Same-reply dedupe first, then the "same as current active content" skip (no need to bother).
    const seen = new Set<string>();
    const candidates: ParsedSelfSuggestion[] = [];
    let duplicatesSkipped = 0;
    for (const candidate of parsed.candidates) {
      const key = selfSuggestionDedupeKey(candidate.content);
      if (seen.has(key)) {
        duplicatesSkipped += 1;
        continue;
      }
      seen.add(key);
      if (companionSelfContentEquals(candidate.content, currentSelf)) {
        duplicatesSkipped += 1;
        continue;
      }
      candidates.push(candidate);
    }
    if (!Number.isFinite(Date.parse(this.now()))) {
      return errResult("SELF_SUGGESTION_STORAGE_FAILED", "自我修订候选读取或保存失败，未保存任何候选。");
    }
    const now = this.now();
    let outcome: { stale: true } | { stale: false; created: number; skipped: number; ids: string[] };
    try {
      outcome = this.suggestionStore.runInTransaction(() => {
        if (!this.sameSummaryBaseline(threadId, snapshot.id, snapshot.version)
          || !this.sameSelfBaseline(baseActiveRevisionId, baseActiveRevisionVersion)) {
          return { stale: true as const };
        }
        let created = 0;
        let skipped = duplicatesSkipped;
        const ids: string[] = [];
        for (const candidate of candidates) {
          const inserted = this.suggestionStore.insertPending({
            sourceThreadId: threadId,
            sourceSummaryId: snapshot.id,
            sourceSummaryVersion: snapshot.version,
            baseActiveRevisionId,
            baseActiveRevisionVersion,
            content: candidate.content,
            reason: candidate.reason,
            proposedAt: now,
          });
          if (!inserted.ok) throw new CompanionSelfSuggestionError(inserted.code as never, inserted.message);
          if (inserted.data.inserted && inserted.data.suggestion) {
            created += 1;
            ids.push(inserted.data.suggestion.id);
          } else {
            skipped += 1;
          }
        }
        return { stale: false as const, created, skipped, ids };
      });
    } catch {
      return errResult("SELF_SUGGESTION_STORAGE_FAILED", "自我修订候选读取或保存失败，未保存任何候选。");
    }
    if (outcome.stale) return errResult("SELF_SUGGESTION_SOURCE_STALE", "摘要已变化，本次自我修订候选已丢弃。");
    const items: CompanionSelfSuggestionView[] = [];
    for (const id of outcome.ids) {
      const view = this.suggestionStore.getView(id);
      if (view) items.push(view);
    }
    return okResult({ created: outcome.created, duplicatesSkipped: outcome.skipped, items });
  }

  private sameSummaryBaseline(threadId: string, summaryId: string, summaryVersion: number): boolean {
    const active = this.summaryStore.getActive(threadId);
    return active.summary !== null && active.summary.id === summaryId && active.summary.version === summaryVersion;
  }

  private sameSelfBaseline(baseId: string | null, baseVersion: number | null): boolean {
    const active = this.selfStore.getActive();
    return (active?.id ?? null) === baseId && (active?.version ?? null) === baseVersion;
  }

  /** The one invalid-reason decision: source first, then active self. Null = still valid. */
  private invalidReasonFor(suggestion: SuggestionBaseline): CompanionSelfSuggestionInvalidReason | null {
    const active = this.summaryStore.getActive(suggestion.sourceThreadId);
    if (!active.summary || active.summary.id !== suggestion.sourceSummaryId
      || active.summary.version !== suggestion.sourceSummaryVersion) {
      const latest = active.summary
        ? null
        : (this.summaryStore.listHistory(suggestion.sourceThreadId, { limit: 1 })[0] ?? null);
      return invalidReasonFromActive(active, latest?.staleReason ?? null);
    }
    if (!this.sameSelfBaseline(suggestion.baseActiveRevisionId, suggestion.baseActiveRevisionVersion)) {
      return "active_self_changed";
    }
    return null;
  }

  /** Reconcile every pending suggestion globally. Returns how many became invalid. */
  reconcileAll(): { readonly invalidated: number } {
    const pending = this.suggestionStore.listPendingCandidates();
    let invalidated = 0;
    for (const suggestion of pending) {
      const reason = this.invalidReasonFor(suggestion);
      if (reason !== null && this.suggestionStore.markInvalid(suggestion.id, reason, this.now())) invalidated += 1;
    }
    return { invalidated };
  }

  /**
   * Owner review decision: accept creates exactly one inert owner draft in the same transaction
   * (via CompanionSelfStore.createOwnerRevision({activate:false})) and points accepted_revision_id
   * at it; dismiss is permanent. Same decision replays idempotently; a decided suggestion never
   * changes again. Neither path activates anything.
   */
  review(suggestionId: string, decision: string): DomainResult<CompanionSelfSuggestionReviewResult> {
    if (!isCanonicalId(suggestionId)) {
      return errResult("SELF_SUGGESTION_INVALID", "自我修订候选请求无效。", { field: "suggestionId" });
    }
    if (decision !== "accept" && decision !== "dismiss") {
      return errResult("SELF_SUGGESTION_INVALID", "自我修订候选请求无效。", { field: "decision" });
    }
    let first;
    try {
      first = this.suggestionStore.getSuggestion(suggestionId);
    } catch {
      return errResult("SELF_SUGGESTION_STORAGE_FAILED", "自我修订候选读取或保存失败，未保存任何候选。");
    }
    if (!first) return errResult("SELF_SUGGESTION_NOT_FOUND", "自我修订候选不存在或已被处理。");
    if (first.reviewStatus !== "pending") return this.decidedResult(first, decision);

    let outcome:
      | { readonly kind: "accepted"; readonly revision: CompanionSelfRevision }
      | { readonly kind: "dismissed"; readonly reviewedAt: string }
      | { readonly kind: "invalid"; readonly reason: CompanionSelfSuggestionInvalidReason }
      | { readonly kind: "conflict" }
      | { readonly kind: "not_found" }
      | { readonly kind: "changed" };
    try {
      outcome = this.suggestionStore.runInTransaction(() => {
        const current = this.suggestionStore.getSuggestion(suggestionId);
        if (!current) return { kind: "not_found" as const };
        if (current.reviewStatus !== "pending") return { kind: "changed" as const };
        const reason = this.invalidReasonFor(current);
        if (reason !== null) {
          this.suggestionStore.markInvalid(current.id, reason, this.now());
          return { kind: "invalid" as const, reason };
        }
        if (decision === "dismiss") {
          const at = this.now();
          if (!this.suggestionStore.markDismissed(current.id, at)) {
            throw new Error("self suggestion dismiss state changed");
          }
          return { kind: "dismissed" as const, reviewedAt: at };
        }
        const active = this.selfStore.getActive();
        const head = this.selfStore.getHeadRevision();
        const created = this.selfStore.createOwnerRevision({
          actor: { kind: "owner", id: this.selfStore.getIdentity().ownerId },
          expectedHeadRevision: head,
          activate: false,
          content: current.content,
          parentRevisionId: active ? active.id : null,
          sourceRefs: [{ kind: "thread_summary", id: current.sourceSummaryId, revision: current.sourceSummaryVersion }],
          note: `自我修订候选 ${current.id}`,
        });
        if (!created.ok) {
          if (created.code === "SELF_CONFLICT") return { kind: "conflict" as const };
          throw new Error(`createOwnerRevision failed: ${created.code}`);
        }
        if (!this.suggestionStore.markAccepted(current.id, created.data.id, this.now())) {
          throw new Error("self suggestion accept state changed");
        }
        return { kind: "accepted" as const, revision: created.data };
      });
    } catch {
      return errResult("SELF_SUGGESTION_STORAGE_FAILED", "自我修订候选读取或保存失败，未保存任何候选。");
    }
    switch (outcome.kind) {
      case "accepted":
        return okResult({
          decision: "accepted",
          suggestionId,
          acceptedRevisionId: outcome.revision.id,
          revision: outcome.revision,
        });
      case "dismissed":
        return okResult({ decision: "dismissed", suggestionId, reviewedAt: outcome.reviewedAt });
      case "invalid":
        return errResult("SELF_SUGGESTION_INVALID", "自我修订候选请求无效。", { reason: outcome.reason });
      case "conflict":
        return errResult("SELF_SUGGESTION_CONFLICT", "自我修订候选状态已变化，请刷新后重试。");
      case "not_found":
        return errResult("SELF_SUGGESTION_NOT_FOUND", "自我修订候选不存在或已被处理。");
      default:
        return errResult("SELF_SUGGESTION_INVALID", "自我修订候选请求无效。", { reason: "changed" });
    }
  }

  /** Convenience alias used by route/tests: same as review(). */
  reviewSuggestion(suggestionId: string, decision: string): DomainResult<CompanionSelfSuggestionReviewResult> {
    return this.review(suggestionId, decision);
  }

  private decidedResult(
    suggestion: {
      readonly id: string;
      readonly reviewStatus: string;
      readonly reviewedAt: string | null;
      readonly acceptedRevisionId: string | null;
    },
    decision: string,
  ): DomainResult<CompanionSelfSuggestionReviewResult> {
    if (suggestion.reviewStatus === "accepted" && decision === "accept") {
      const acceptedRevisionId = suggestion.acceptedRevisionId ?? "";
      const revision = acceptedRevisionId ? this.selfStore.getRevision(acceptedRevisionId) : null;
      if (!revision) {
        return errResult("SELF_SUGGESTION_STORAGE_FAILED", "自我修订候选读取或保存失败，未保存任何候选。");
      }
      return okResult({ decision: "accepted", suggestionId: suggestion.id, acceptedRevisionId, revision });
    }
    if (suggestion.reviewStatus === "dismissed" && decision === "dismiss") {
      return okResult({ decision: "dismissed", suggestionId: suggestion.id, reviewedAt: suggestion.reviewedAt ?? "" });
    }
    return errResult("SELF_SUGGESTION_INVALID", "自我修订候选请求无效。", { reason: "already_decided" });
  }
}
