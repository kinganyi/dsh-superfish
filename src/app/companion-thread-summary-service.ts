/**
 * Companion thread-summary generation orchestration (Phase 2 P2).
 *
 * This is a pure host-trusted orchestration layer. It never calls a model, engine or attempt
 * runtime: the injected generator receives only an explicit, bounded text projection, and the
 * injected summary store remains the sole writer. The service does not create records, core
 * memory, self revisions or messages, and does not automatically trigger on new messages.
 *
 * Coverage policy:
 *  - A thread with at most `maxInputMessages` messages is rebuilt from the full current thread
 *    (`previousSummary` is omitted).
 *  - A longer thread may only roll forward from its latest raw `active` summary: the generator
 *    receives that summary plus messages strictly after its `coveredEndSeq`; the recorded source
 *    ids are the previous source ids union the new ids, in ascending seq order.
 *  - A missing previous summary on a long thread returns SUMMARY_ROLLUP_REQUIRED. Any missing,
 *    reordered or range-mismatched previous source returns SUMMARY_SOURCE_INCOMPLETE. An active
 *    summary with broken sources is never silently replaced by a summary of a shortened thread.
 *  - A terminal (`stale` or `retired`) row is not a rollup base; it is kept in history.
 *  - Forget tombstones are durable: a short full rebuild keeps seq coverage but replaces every
 *    tombstoned message's text with the fixed placeholder `[已遗忘]` (its id stays only in
 *    sourceMessageIds; original text is never sent). Rolling from a previous active summary
 *    whose explicit sources include a tombstone is refused with SUMMARY_SOURCE_FORGOTTEN.
 *    Tombstones are re-read after the generator resolves and before recordGenerated: a newly
 *    added tombstone covering any source makes the run fail with SUMMARY_SOURCE_FORGOTTEN and
 *    write nothing (the old active row stays exactly as it was — usually stale after forget).
 *
 * Input policy: generator messages are text-only projections (id, seq, role, text, createdAt).
 * Per-message and total text limits are rejected with SUMMARY_INPUT_TOO_LARGE; text is never
 * silently truncated, and source ids always cover the full recorded source set.
 */
import {
  COMPANION_THREAD_SUMMARY_LIMITS,
  type CompanionThreadSummary,
  type CompanionThreadSummaryStaleReason,
  type CompanionThreadSummaryStatus,
} from "../domain/companion-thread-summary.ts";
import { errResult, okResult, type DomainResult } from "../domain/types.ts";
import type {
  CompanionSequencedMessage,
  CompanionStore,
} from "../storage/companion-store.ts";
import type {
  CompanionThreadSummaryHistoryOptions,
  CompanionThreadSummaryStore,
} from "../storage/companion-thread-summary-store.ts";
import { CompanionThreadSummaryGenerationError } from "./companion-thread-summary-generator.ts";

export const COMPANION_THREAD_SUMMARY_SERVICE_DEFAULTS = Object.freeze({
  maxInputMessages: 80,
  maxInputChars: 120_000,
  maxMessageChars: 32_000,
} as const);

export interface CompanionThreadSummaryGenerateMessage {
  readonly id: string;
  readonly seq: number;
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly createdAt: string;
}

export interface CompanionThreadSummaryPreviousSummary {
  readonly version: number;
  readonly text: string;
  readonly coveredEndSeq: number;
}

/** Minimal generator input. No message details, tool payloads, model metadata or keys. */
export interface CompanionThreadSummaryGenerateInput {
  readonly threadId: string;
  readonly messages: readonly CompanionThreadSummaryGenerateMessage[];
  readonly previousSummary?: CompanionThreadSummaryPreviousSummary;
  readonly sourceMessageIds: readonly string[];
}

export interface CompanionThreadSummaryGenerateOutput {
  readonly text: string;
  readonly modelRunId?: string | null;
}

/** Per-call context; the request abort signal is forwarded so cancelled work never writes. */
export interface CompanionThreadSummaryGenerateContext {
  readonly signal?: AbortSignal;
  /** Host-internal call source; never accepted from an HTTP body. Defaults to summary_manual. */
  readonly sourceKind?: "summary_manual" | "summary_auto";
  /** Host-internal optional source id. Summary calls leave this null. */
  readonly sourceId?: string | null;
}

export interface CompanionThreadSummaryServiceOptions {
  readonly summaryStore: Pick<
    CompanionThreadSummaryStore, "getActive" | "listHistory" | "recordGenerated"
  >;
  readonly companionStore: Pick<CompanionStore, "getThread" | "messagesWithSeq">
    & Partial<Pick<CompanionStore, "forgottenMessageIds">>;
  readonly generate: (
    input: CompanionThreadSummaryGenerateInput,
    context?: CompanionThreadSummaryGenerateContext,
  ) => Promise<CompanionThreadSummaryGenerateOutput>;
  /** Optional clock; per-call `now` wins. Invalid or throwing clocks never write. */
  readonly now?: () => string;
  /** Full-thread rebuild threshold; above it only explicit previous-summary rolling is allowed. */
  readonly maxInputMessages?: number;
  /** Maximum total code points of included message text plus previous summary text. */
  readonly maxInputChars?: number;
  /** Maximum code points of each included message text (and previous summary text). */
  readonly maxMessageChars?: number;
}

export interface CompanionThreadSummaryRunOptions {
  readonly force?: boolean;
  readonly now?: string;
  /** Optional caller abort signal (HTTP disconnect). Aborted runs return a failure, never write. */
  readonly signal?: AbortSignal;
  /** Host-internal only (scheduler uses summary_auto); never from an HTTP body. */
  readonly sourceKind?: "summary_manual" | "summary_auto";
}

export type CompanionThreadSummaryNoopReason = "up_to_date";

export interface CompanionThreadSummaryRunResult {
  readonly summary: CompanionThreadSummary;
  readonly generated: boolean;
  readonly reason?: CompanionThreadSummaryNoopReason;
  /**
   * Whether the injected generator was invoked for this call. Set conservatively to true just
   * before the generate call starts (a later throw/invalid result still counts as an attempt).
   * Optional only for backward compatibility with older test fixtures; this service always sets it.
   */
  readonly didCallModel?: boolean;
}

export type CompanionThreadSummaryServiceErrorCode =
  | "SUMMARY_INVALID"
  | "SUMMARY_THREAD_NOT_FOUND"
  | "SUMMARY_EMPTY_THREAD"
  | "SUMMARY_ROLLUP_REQUIRED"
  | "SUMMARY_SOURCE_INCOMPLETE"
  | "SUMMARY_SOURCE_FORGOTTEN"
  | "SUMMARY_SOURCE_LIMIT_EXCEEDED"
  | "SUMMARY_INPUT_TOO_LARGE"
  | "SUMMARY_MODEL_UNAVAILABLE"
  | "SUMMARY_GENERATION_FAILED"
  | "SUMMARY_GENERATION_INVALID"
  | "SUMMARY_STORAGE_FAILED";

const ERROR_MESSAGES: Readonly<Record<CompanionThreadSummaryServiceErrorCode, string>> = Object.freeze({
  SUMMARY_INVALID: "摘要请求无效。",
  SUMMARY_THREAD_NOT_FOUND: "对话不存在，无法生成摘要。",
  SUMMARY_EMPTY_THREAD: "空对话不能生成摘要。",
  SUMMARY_ROLLUP_REQUIRED: "对话消息超过单次输入上限，且没有可用的上一版摘要。",
  SUMMARY_SOURCE_INCOMPLETE: "上一版摘要的来源消息不完整，已停止生成。",
  SUMMARY_SOURCE_FORGOTTEN: "部分来源消息已被遗忘，未写入新摘要。",
  SUMMARY_SOURCE_LIMIT_EXCEEDED: "摘要来源消息数量超过上限，已停止生成。",
  SUMMARY_INPUT_TOO_LARGE: "待摘要内容超过输入上限，已停止生成。",
  SUMMARY_MODEL_UNAVAILABLE: "当前没有可用的对话模型，未生成摘要。",
  SUMMARY_GENERATION_FAILED: "摘要生成失败，未写入新版本。",
  SUMMARY_GENERATION_INVALID: "摘要生成结果格式无效，未写入新版本。",
  SUMMARY_STORAGE_FAILED: "摘要读取或保存失败，未写入新版本。",
});

const ROUTE_MESSAGES: Readonly<Record<string, string>> = Object.freeze({
  ...ERROR_MESSAGES,
  COMPANION_THREAD_SUMMARY_DISABLED: "对话摘要功能未启用。",
  COMPANION_THREAD_SUMMARY_ERROR: "此次对话摘要操作未完成，请稍后重试。",
});

/** Fixed, content-free message for a summary service/route error code. */
export function companionThreadSummaryErrorMessage(code: string): string {
  return ROUTE_MESSAGES[code] ?? ROUTE_MESSAGES.COMPANION_THREAD_SUMMARY_ERROR!;
}

/** Safe HTTP status mapping for manual thread-summary routes. */
export function companionThreadSummaryErrorStatus(code: string): number {
  switch (code) {
    case "SUMMARY_INVALID":
    case "SUMMARY_INPUT_TOO_LARGE":
      return 400;
    case "SUMMARY_THREAD_NOT_FOUND":
    case "COMPANION_THREAD_SUMMARY_DISABLED":
      return 404;
    case "SUMMARY_EMPTY_THREAD":
    case "SUMMARY_ROLLUP_REQUIRED":
    case "SUMMARY_SOURCE_INCOMPLETE":
    case "SUMMARY_SOURCE_FORGOTTEN":
    case "SUMMARY_SOURCE_LIMIT_EXCEEDED":
      return 409;
    case "SUMMARY_MODEL_UNAVAILABLE":
      return 503;
    case "SUMMARY_GENERATION_FAILED":
    case "SUMMARY_GENERATION_INVALID":
      return 502;
    default:
      return 500;
  }
}

export const COMPANION_THREAD_SUMMARY_HISTORY_PAGE = Object.freeze({
  defaultLimit: 10,
  maxLimit: 20,
} as const);

/** Safe owner-facing summary view: never includes the internal owner id or DB row fields. */
export interface CompanionThreadSummaryView {
  readonly id: string;
  readonly threadId: string;
  readonly version: number;
  readonly coveredStartSeq: number;
  readonly coveredEndSeq: number;
  readonly sourceMessageIds: readonly string[];
  readonly text: string;
  readonly status: CompanionThreadSummaryStatus;
  readonly generationKind: CompanionThreadSummary["generationKind"];
  readonly modelRunId: string | null;
  readonly createdAt: string;
  readonly activatedAt: string;
  readonly retiredAt: string | null;
  readonly staleReason: string | null;
}

export interface CompanionThreadSummaryHistoryPage {
  readonly items: readonly CompanionThreadSummaryView[];
  readonly limit: number;
  readonly offset: number;
  readonly hasMore: boolean;
}

export interface CompanionThreadSummarySnapshot {
  readonly threadId: string;
  /** Usable active summary (null when there is none or the raw active row is stale). */
  readonly active: CompanionThreadSummaryView | null;
  /** Why the raw active row is unusable right now; null when active is usable or absent. */
  readonly staleReason: CompanionThreadSummaryStaleReason | null;
  /** Latest row regardless of status; a logically stale active row is shown with status "stale". */
  readonly current: CompanionThreadSummaryView | null;
  readonly history: CompanionThreadSummaryHistoryPage;
  readonly limits: {
    readonly textMaxChars: number;
    readonly maxSourceMessages: number;
    readonly historyDefaultLimit: number;
    readonly historyMaxLimit: number;
  };
}

const UNSAFE_ID = /[\u0000-\u0020\u007F-\u009F\u061C\u200B-\u200F\u2028\u2029\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/u;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const MAX_INPUT_MESSAGES = COMPANION_THREAD_SUMMARY_LIMITS.maxSourceMessages;
const MAX_SOURCE_MESSAGES = COMPANION_THREAD_SUMMARY_LIMITS.maxSourceMessages;
const ID_MAX_CHARS = COMPANION_THREAD_SUMMARY_LIMITS.idMaxChars;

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

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function hasMethods(value: unknown, names: readonly string[]): boolean {
  if ((typeof value !== "object" && typeof value !== "function") || value === null) return false;
  return names.every((name) => typeof (value as Record<string, unknown>)[name] === "function");
}

function isCanonicalId(value: unknown): value is string {
  return typeof value === "string"
    && value.length >= 1
    && value.length <= ID_MAX_CHARS
    && value.trim() === value
    && value.isWellFormed()
    && !UNSAFE_ID.test(value);
}

function isCanonicalIso(value: unknown): value is string {
  if (typeof value !== "string" || !ISO_UTC.test(value)) return false;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value;
}

function fail<T = never>(
  code: CompanionThreadSummaryServiceErrorCode,
  detail?: Readonly<Record<string, unknown>>,
  didCallModel = false,
): DomainResult<T> {
  return errResult<T>(code, ERROR_MESSAGES[code], { ...(detail ?? {}), didCallModel });
}

/** Fixed, content-free stand-in sent to the generator for a tombstoned source message. */
export const COMPANION_THREAD_SUMMARY_FORGOTTEN_PLACEHOLDER = "[已遗忘]";

function projectMessage(message: CompanionSequencedMessage): CompanionThreadSummaryGenerateMessage {
  return {
    id: message.id,
    seq: message.seq,
    role: message.role,
    text: message.forgotten === true ? COMPANION_THREAD_SUMMARY_FORGOTTEN_PLACEHOLDER : message.text,
    createdAt: message.createdAt,
  };
}

function projectSummaryForView(
  summary: CompanionThreadSummary,
  active: { readonly summary: CompanionThreadSummary | null; readonly staleReason: CompanionThreadSummaryStaleReason | null },
): CompanionThreadSummaryView {
  // `getActive` is a pure read: a raw active row whose coverage is no longer current is reported
  // as logically stale. Expose that effective state without rewriting the persisted row.
  const effectivelyStale = summary.status === "active" && active.summary === null;
  return {
    id: summary.id,
    threadId: summary.threadId,
    version: summary.version,
    coveredStartSeq: summary.coveredStartSeq,
    coveredEndSeq: summary.coveredEndSeq,
    sourceMessageIds: [...summary.sourceMessageIds],
    text: summary.text,
    status: effectivelyStale ? "stale" : summary.status,
    generationKind: summary.generationKind,
    modelRunId: summary.modelRunId,
    createdAt: summary.createdAt,
    activatedAt: summary.activatedAt,
    retiredAt: summary.retiredAt,
    staleReason: effectivelyStale ? (active.staleReason ?? "corrupt") : summary.staleReason,
  };
}

function isAbortSignalLike(value: unknown): value is AbortSignal {
  if (typeof value !== "object" || value === null) return false;
  const signal = value as Partial<AbortSignal>;
  return typeof signal.aborted === "boolean"
    && typeof signal.addEventListener === "function"
    && typeof signal.removeEventListener === "function";
}

interface PreviousAnalysis {
  readonly sourceMessages: readonly CompanionSequencedMessage[];
  readonly newMessages: readonly CompanionSequencedMessage[];
}

export class CompanionThreadSummaryService {
  private readonly summaryStore: CompanionThreadSummaryServiceOptions["summaryStore"];
  private readonly companionStore: CompanionThreadSummaryServiceOptions["companionStore"];
  private readonly generate: CompanionThreadSummaryServiceOptions["generate"];
  private readonly now?: () => string;
  private readonly maxInputMessages: number;
  private readonly maxInputChars: number;
  private readonly maxMessageChars: number;
  /** Per-thread FIFO tails: default concurrent calls dedupe after the first committed version. */
  private readonly tails = new Map<string, Promise<void>>();

  constructor(options: CompanionThreadSummaryServiceOptions) {
    if (!isPlainRecord(options)) throw new Error("CompanionThreadSummaryService options 缺失");
    if (!hasMethods(options.summaryStore, ["getActive", "listHistory", "recordGenerated"])) {
      throw new Error("CompanionThreadSummaryService 需要 summaryStore");
    }
    if (!hasMethods(options.companionStore, ["getThread", "messagesWithSeq"])) {
      throw new Error("CompanionThreadSummaryService 需要 companionStore（含 messagesWithSeq）");
    }
    if (options.companionStore.forgottenMessageIds !== undefined
      && typeof options.companionStore.forgottenMessageIds !== "function") {
      throw new Error("CompanionThreadSummaryService companionStore.forgottenMessageIds 必须为函数");
    }
    if (typeof options.generate !== "function") throw new Error("CompanionThreadSummaryService 需要 generate");
    if (options.now !== undefined && typeof options.now !== "function") {
      throw new Error("CompanionThreadSummaryService now 必须为函数");
    }
    const maxInputMessages = options.maxInputMessages
      ?? COMPANION_THREAD_SUMMARY_SERVICE_DEFAULTS.maxInputMessages;
    const maxInputChars = options.maxInputChars ?? COMPANION_THREAD_SUMMARY_SERVICE_DEFAULTS.maxInputChars;
    const maxMessageChars = options.maxMessageChars ?? COMPANION_THREAD_SUMMARY_SERVICE_DEFAULTS.maxMessageChars;
    if (!isPositiveSafeInteger(maxInputMessages) || maxInputMessages > MAX_INPUT_MESSAGES) {
      throw new Error(`maxInputMessages 必须为 1..${MAX_INPUT_MESSAGES} 的整数`);
    }
    if (!isPositiveSafeInteger(maxInputChars)) throw new Error("maxInputChars 必须为正整数");
    if (!isPositiveSafeInteger(maxMessageChars)) throw new Error("maxMessageChars 必须为正整数");
    this.summaryStore = options.summaryStore;
    this.companionStore = options.companionStore;
    this.generate = options.generate;
    this.now = options.now;
    this.maxInputMessages = maxInputMessages;
    this.maxInputChars = maxInputChars;
    this.maxMessageChars = maxMessageChars;
  }

  /**
   * Summarize one existing non-empty thread, or return its usable active summary unchanged.
   * Per-thread calls are serialized across the await; concurrent default calls therefore yield
   * one generated version plus one up-to-date no-op. `force: true` intentionally regenerates
   * (on a long thread it rolls the latest active summary even when it covers the same end seq).
   */
  async summarizeThread(
    threadId: string,
    options: CompanionThreadSummaryRunOptions = {},
  ): Promise<DomainResult<CompanionThreadSummaryRunResult>> {
    if (!isCanonicalId(threadId)) return fail("SUMMARY_INVALID");
    if (!isPlainRecord(options)) return fail("SUMMARY_INVALID");
    for (const key of Object.keys(options)) {
      if (key !== "force" && key !== "now" && key !== "signal" && key !== "sourceKind") return fail("SUMMARY_INVALID");
    }
    if (options.force !== undefined && typeof options.force !== "boolean") return fail("SUMMARY_INVALID");
    if (options.now !== undefined && !isCanonicalIso(options.now)) return fail("SUMMARY_INVALID");
    if (options.signal !== undefined && !isAbortSignalLike(options.signal)) return fail("SUMMARY_INVALID");
    if (options.sourceKind !== undefined && options.sourceKind !== "summary_manual" && options.sourceKind !== "summary_auto") {
      return fail("SUMMARY_INVALID");
    }
    const force = options.force === true;
    const explicitNow = options.now;
    const signal: AbortSignal | undefined = isAbortSignalLike(options.signal) ? options.signal : undefined;
    const sourceKind = options.sourceKind === "summary_auto" ? "summary_auto" : "summary_manual";
    return this.serialize(threadId, () => this.runLocked(threadId, force, explicitNow, signal, sourceKind));
  }

  /**
   * Owner-facing read projection: usable active summary, effective stale/current state and a
   * newest-first history page. Pure read; unknown thread ids return SUMMARY_THREAD_NOT_FOUND.
   */
  snapshot(
    threadId: string,
    options: CompanionThreadSummaryHistoryOptions = {},
  ): DomainResult<CompanionThreadSummarySnapshot> {
    if (!isCanonicalId(threadId)) return fail("SUMMARY_INVALID");
    if (!isPlainRecord(options)) return fail("SUMMARY_INVALID");
    for (const key of Object.keys(options)) {
      if (key !== "limit" && key !== "offset") return fail("SUMMARY_INVALID");
    }
    const limit = options.limit ?? COMPANION_THREAD_SUMMARY_HISTORY_PAGE.defaultLimit;
    const offset = options.offset ?? 0;
    if (
      typeof limit !== "number" || !Number.isSafeInteger(limit)
      || limit < 1 || limit > COMPANION_THREAD_SUMMARY_HISTORY_PAGE.maxLimit
    ) return fail("SUMMARY_INVALID");
    if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) {
      return fail("SUMMARY_INVALID");
    }
    try {
      if (!this.companionStore.getThread(threadId)) return fail("SUMMARY_THREAD_NOT_FOUND");
      const active = this.summaryStore.getActive(threadId);
      const rows = this.summaryStore.listHistory(threadId, { limit: limit + 1, offset });
      const hasMore = rows.length > limit;
      const items = rows.slice(0, limit).map((row) => projectSummaryForView(row, active));
      const latestRow = offset === 0
        ? (rows[0] ?? null)
        : (this.summaryStore.listHistory(threadId, { limit: 1, offset: 0 })[0] ?? null);
      return okResult({
        threadId,
        active: active.summary ? projectSummaryForView(active.summary, active) : null,
        staleReason: active.staleReason,
        current: latestRow ? projectSummaryForView(latestRow, active) : null,
        history: { items, limit, offset, hasMore },
        limits: {
          textMaxChars: COMPANION_THREAD_SUMMARY_LIMITS.textMaxChars,
          maxSourceMessages: COMPANION_THREAD_SUMMARY_LIMITS.maxSourceMessages,
          historyDefaultLimit: COMPANION_THREAD_SUMMARY_HISTORY_PAGE.defaultLimit,
          historyMaxLimit: COMPANION_THREAD_SUMMARY_HISTORY_PAGE.maxLimit,
        },
      });
    } catch {
      return fail("SUMMARY_STORAGE_FAILED");
    }
  }

  private async serialize<T>(threadId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(threadId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const tail = previous.then(() => gate);
    this.tails.set(threadId, tail);
    await previous;
    try {
      return await work();
    } finally {
      release();
      if (this.tails.get(threadId) === tail) this.tails.delete(threadId);
    }
  }

  private async runLocked(
    threadId: string,
    force: boolean,
    explicitNow: string | undefined,
    signal: AbortSignal | undefined,
    sourceKind: "summary_manual" | "summary_auto",
  ): Promise<DomainResult<CompanionThreadSummaryRunResult>> {
    let didCallModel = false;
    try {
      if (signal?.aborted) return fail("SUMMARY_GENERATION_FAILED");
      const thread = this.companionStore.getThread(threadId);
      if (!thread) return fail("SUMMARY_THREAD_NOT_FOUND");
      const messages = this.loadMessages(threadId);
      if (messages.length === 0) return fail("SUMMARY_EMPTY_THREAD");
      // Snapshot the durable forget state together with the loaded messages. This snapshot is
      // compared with a fresh read after the model await (A2 TOCTOU guard).
      const forgottenAtStart = this.forgottenSet(threadId, messages);

      const active = this.summaryStore.getActive(threadId).summary;
      if (active && !force) {
        return okResult({ summary: active, generated: false, reason: "up_to_date", didCallModel: false });
      }

      const latest = this.summaryStore.listHistory(threadId, { limit: 1 })[0] ?? null;
      const previous = latest?.status === "active" ? latest : null;

      let selectedMessages: CompanionSequencedMessage[];
      let sourceMessages: CompanionSequencedMessage[];
      let previousForGenerator: CompanionThreadSummaryPreviousSummary | undefined;

      if (messages.length <= this.maxInputMessages) {
        // Full rebuild from all current messages. A raw active row whose explicit sources were
        // lost is still protected: never replace it with a summary of a shortened thread.
        if (previous) {
          const analyzed = this.analyzePrevious(previous, messages);
          if (!analyzed) return fail("SUMMARY_SOURCE_INCOMPLETE");
        }
        selectedMessages = messages;
        sourceMessages = messages;
      } else {
        if (!previous) return fail("SUMMARY_ROLLUP_REQUIRED");
        // Never send an old summary that may quote forgotten content back to the model, and
        // never roll its source list forward into a new active row.
        if (previous.sourceMessageIds.some((id) => forgottenAtStart.has(id))) {
          return fail("SUMMARY_SOURCE_FORGOTTEN");
        }
        const analyzed = this.analyzePrevious(previous, messages);
        if (!analyzed) return fail("SUMMARY_SOURCE_INCOMPLETE");
        selectedMessages = [...analyzed.newMessages];
        sourceMessages = [...analyzed.sourceMessages, ...analyzed.newMessages];
        if (sourceMessages.length > MAX_SOURCE_MESSAGES) return fail("SUMMARY_SOURCE_LIMIT_EXCEEDED");
        previousForGenerator = {
          version: previous.version,
          text: previous.text,
          coveredEndSeq: previous.coveredEndSeq,
        };
      }

      if (!this.inputFits(selectedMessages, previousForGenerator)) return fail("SUMMARY_INPUT_TOO_LARGE");
      const sourceMessageIds = sourceMessages.map((message) => message.id);
      const coveredStartSeq = sourceMessages[0]!.seq;
      const coveredEndSeq = sourceMessages[sourceMessages.length - 1]!.seq;
      if (coveredEndSeq !== messages[messages.length - 1]!.seq) return fail("SUMMARY_SOURCE_INCOMPLETE");

      const generatorInput: CompanionThreadSummaryGenerateInput = {
        threadId,
        messages: selectedMessages.map(projectMessage),
        ...(previousForGenerator ? { previousSummary: previousForGenerator } : {}),
        sourceMessageIds,
      };
      didCallModel = true;
      let generated: unknown;
      try {
        generated = await this.generate(generatorInput, {
          sourceKind,
          ...(signal ? { signal } : {}),
        });
      } catch (error) {
        if (error instanceof CompanionThreadSummaryGenerationError) {
          if (error.code === "SUMMARY_MODEL_UNAVAILABLE") return fail("SUMMARY_MODEL_UNAVAILABLE", undefined, didCallModel);
          if (error.code === "SUMMARY_GENERATION_INVALID") return fail("SUMMARY_GENERATION_INVALID", undefined, didCallModel);
        }
        return fail("SUMMARY_GENERATION_FAILED", undefined, didCallModel);
      }
      // A request cancelled while the generator was awaiting must never be persisted as success.
      if (signal?.aborted) return fail("SUMMARY_GENERATION_FAILED", undefined, didCallModel);
      if (!isPlainRecord(generated) || typeof generated.text !== "string") {
        return fail("SUMMARY_GENERATION_INVALID", undefined, didCallModel);
      }
      let modelRunId: string | undefined;
      if (generated.modelRunId !== undefined && generated.modelRunId !== null) {
        if (typeof generated.modelRunId !== "string") return fail("SUMMARY_GENERATION_INVALID", undefined, didCallModel);
        modelRunId = generated.modelRunId;
      }

      // Re-read tombstones immediately before the write. A forget that landed while the model
      // was running must never be undone by persisting the content it was asked to forget.
      let afterMessages: CompanionSequencedMessage[];
      try {
        afterMessages = this.loadMessages(threadId);
      } catch {
        return fail("SUMMARY_STORAGE_FAILED", undefined, didCallModel);
      }
      let afterForgotten: ReadonlySet<string>;
      try {
        afterForgotten = this.forgottenSet(threadId, afterMessages);
      } catch {
        return fail("SUMMARY_STORAGE_FAILED", undefined, didCallModel);
      }
      if (sourceMessageIds.some((id) => afterForgotten.has(id) && !forgottenAtStart.has(id))) {
        return fail("SUMMARY_SOURCE_FORGOTTEN", undefined, didCallModel);
      }

      let now = explicitNow;
      if (now === undefined && this.now) {
        try {
          now = this.now();
        } catch {
          return fail("SUMMARY_STORAGE_FAILED", undefined, didCallModel);
        }
        if (!isCanonicalIso(now)) return fail("SUMMARY_INVALID", undefined, didCallModel);
      }

      let recorded: DomainResult<CompanionThreadSummary>;
      try {
        recorded = this.summaryStore.recordGenerated({
          threadId,
          text: generated.text,
          sourceMessageIds: [...sourceMessageIds],
          coveredStartSeq,
          coveredEndSeq,
          ...(modelRunId !== undefined ? { modelRunId } : {}),
          ...(now !== undefined ? { now } : {}),
        });
      } catch {
        return fail("SUMMARY_STORAGE_FAILED", undefined, didCallModel);
      }
      if (!recorded.ok) return errResult(recorded.code, recorded.message, { ...(recorded.detail ?? {}), didCallModel });
      return okResult({ summary: recorded.data, generated: true, didCallModel: true });
    } catch {
      return fail("SUMMARY_STORAGE_FAILED", undefined, didCallModel);
    }
  }

  private loadMessages(threadId: string): CompanionSequencedMessage[] {
    const rows = this.companionStore.messagesWithSeq(threadId);
    if (!Array.isArray(rows)) throw new Error("messagesWithSeq returned non-array");
    const sorted = [...rows].sort((a, b) => a.seq - b.seq);
    for (let index = 0; index < sorted.length; index += 1) {
      if (index > 0 && sorted[index]!.seq <= sorted[index - 1]!.seq) {
        throw new Error("duplicate message sequence");
      }
    }
    return sorted;
  }

  /**
   * Durable forget tombstones for one thread. Uses the store's read-only helper when available
   * (the real CompanionStore) and otherwise falls back to the `forgotten` flag on messages.
   */
  private forgottenSet(
    threadId: string,
    messages?: readonly CompanionSequencedMessage[],
  ): ReadonlySet<string> {
    const store = this.companionStore;
    if (typeof store.forgottenMessageIds === "function") {
      const ids: unknown = store.forgottenMessageIds(threadId);
      if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string")) {
        throw new Error("forgottenMessageIds returned invalid data");
      }
      return new Set(ids as string[]);
    }
    const rows = messages ?? this.loadMessages(threadId);
    return new Set(rows.filter((message) => message.forgotten === true).map((message) => message.id));
  }

  /**
   * Validate that the raw active row's explicit sources still exist in ascending seq order and
   * exactly span its recorded range. New messages are strictly after coveredEndSeq.
   */
  private analyzePrevious(
    previous: CompanionThreadSummary,
    messages: readonly CompanionSequencedMessage[],
  ): PreviousAnalysis | null {
    if (previous.sourceMessageIds.length === 0) return null;
    const byId = new Map(messages.map((message) => [message.id, message] as const));
    const sourceMessages: CompanionSequencedMessage[] = [];
    let lastSeq = -1;
    for (const id of previous.sourceMessageIds) {
      const message = byId.get(id);
      if (!message || message.seq <= lastSeq) return null;
      sourceMessages.push(message);
      lastSeq = message.seq;
    }
    const first = sourceMessages[0]!;
    const last = sourceMessages[sourceMessages.length - 1]!;
    if (first.seq !== previous.coveredStartSeq || last.seq !== previous.coveredEndSeq) return null;
    const latestSeq = messages[messages.length - 1]!.seq;
    if (lastSeq > latestSeq) return null;
    return {
      sourceMessages,
      newMessages: messages.filter((message) => message.seq > lastSeq),
    };
  }

  /** Char limits count Unicode code points across included message text + previous summary text. */
  private inputFits(
    messages: readonly CompanionSequencedMessage[],
    previous: CompanionThreadSummaryPreviousSummary | undefined,
  ): boolean {
    let total = 0;
    for (const message of messages) {
      const text = message.forgotten === true ? COMPANION_THREAD_SUMMARY_FORGOTTEN_PLACEHOLDER : message.text;
      const chars = codePointLength(text);
      if (chars > this.maxMessageChars) return false;
      total += chars;
      if (total > this.maxInputChars) return false;
    }
    if (previous) {
      const chars = codePointLength(previous.text);
      if (chars > this.maxMessageChars) return false;
      total += chars;
      if (total > this.maxInputChars) return false;
    }
    return true;
  }
}
