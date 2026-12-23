/**
 * Companion thread-summary contracts (control database, migration 0029 / v44).
 *
 * A thread summary is a host-trusted, bounded, untrusted-as-data condensation of an explicit
 * range of one Companion thread. It is NOT a fact, record, core memory, self revision or
 * attempt. It grants no tools and is never produced or written by a model tool: only the host
 * system entrypoint (`recordGenerated`) records a summary it already obtained. No generation,
 * candidate selection, forgetting or automatic summarisation is implemented here.
 *
 * Lifecycle is append-only: a new active row retires (or stales) the previous active row and
 * becomes version N+1 for that thread. Active rows are unique per thread. Terminal rows are
 * immutable forever. Rows survive message deletion so staleness stays observable; they are
 * removed only when their owning thread is deleted (existing owner delete contract, FK cascade).
 */
export const COMPANION_THREAD_SUMMARY_GENERATION_KIND = "trusted_model_summary" as const;
export type CompanionThreadSummaryGenerationKind = typeof COMPANION_THREAD_SUMMARY_GENERATION_KIND;

/** Closed status whitelist. `retired`/`stale` are terminal. */
export const COMPANION_THREAD_SUMMARY_STATUSES = Object.freeze([
  "active",
  "retired",
  "stale",
] as const);
export type CompanionThreadSummaryStatus = (typeof COMPANION_THREAD_SUMMARY_STATUSES)[number];

/**
 * Hard limits. Text length is Unicode code points (matching SQLite `length()`), not UTF-16
 * code units. `maxSourceMessages` bounds one summary's explicit source id array.
 */
export const COMPANION_THREAD_SUMMARY_LIMITS = Object.freeze({
  textMaxChars: 4000,
  maxSourceMessages: 200,
  idMaxChars: 128,
  maxModelRunIdChars: 256,
  maxStaleReasonChars: 500,
  maxMessageIdChars: 128,
  maxPageSize: 200,
  sourceMessageIdsJsonMaxChars: 65_536,
} as const);

export interface CompanionThreadSummary {
  readonly id: string;
  readonly ownerId: string;
  readonly threadId: string;
  /** Per-thread summary version: 1, 2, 3… (monotonic across statuses). */
  readonly version: number;
  readonly coveredStartSeq: number;
  readonly coveredEndSeq: number;
  /** Explicit source message ids, unique and ordered by ascending message seq. */
  readonly sourceMessageIds: readonly string[];
  /** Untrusted generated text, stored as data only. */
  readonly text: string;
  readonly status: CompanionThreadSummaryStatus;
  readonly generationKind: CompanionThreadSummaryGenerationKind;
  readonly modelRunId: string | null;
  readonly createdAt: string;
  readonly activatedAt: string;
  /** Terminal instant (retired or stale); null while active. */
  readonly retiredAt: string | null;
  readonly staleReason: string | null;
}

/** Why an `active` row is not usable as context right now. */
export type CompanionThreadSummaryStaleReason =
  | "thread_missing"
  | "empty_thread"
  | "thread_advanced"
  | "source_missing"
  | "source_forgotten"
  | "range_mismatch"
  | "corrupt";

export interface CompanionThreadSummaryActive {
  readonly summary: CompanionThreadSummary | null;
  /** Null when a usable summary exists or when no active row exists. */
  readonly staleReason: CompanionThreadSummaryStaleReason | null;
}

export type CompanionThreadSummaryErrorCode =
  | "THREAD_SUMMARY_INVALID"
  | "THREAD_SUMMARY_FORBIDDEN"
  | "THREAD_SUMMARY_NOT_FOUND"
  | "THREAD_SUMMARY_CONFLICT"
  | "THREAD_SUMMARY_STORAGE_FAILED";

export class CompanionThreadSummaryError extends Error {
  readonly code: CompanionThreadSummaryErrorCode;
  readonly detail?: Readonly<Record<string, unknown>>;

  constructor(
    code: CompanionThreadSummaryErrorCode,
    message: string,
    detail?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
    this.name = "CompanionThreadSummaryError";
    this.code = code;
    this.detail = detail;
  }
}
