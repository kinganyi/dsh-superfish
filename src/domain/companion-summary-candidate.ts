/**
 * Companion summary-candidate contracts (control database, migration 0038 / v53).
 *
 * A summary candidate is a host-generated, owner-reviewed suggestion extracted from one active
 * thread summary. It is NOT a record: it lives in its own side table, never enters the model
 * context, recall FTS, pending proposals or any permission surface. Only an explicit owner
 * `accept` creates an ordinary `sf_companion_records` row, inside the same transaction.
 */
import { sha256Hex } from "./hashing.ts";

export const COMPANION_SUMMARY_CANDIDATE_KINDS = Object.freeze(
  ["memory", "reflection"] as const,
);
export type CompanionSummaryCandidateKind = (typeof COMPANION_SUMMARY_CANDIDATE_KINDS)[number];

export const COMPANION_SUMMARY_CANDIDATE_REVIEW_STATUSES = Object.freeze([
  "pending",
  "accepted",
  "rejected",
  "invalid",
] as const);
export type CompanionSummaryCandidateReviewStatus =
  (typeof COMPANION_SUMMARY_CANDIDATE_REVIEW_STATUSES)[number];

export const COMPANION_SUMMARY_CANDIDATE_INVALID_REASONS = Object.freeze([
  "source_summary_superseded",
  "source_summary_stale",
  "source_summary_forgotten",
  "source_summary_missing",
] as const);
export type CompanionSummaryCandidateInvalidReason =
  (typeof COMPANION_SUMMARY_CANDIDATE_INVALID_REASONS)[number];

export const COMPANION_SUMMARY_CANDIDATE_LIMITS = Object.freeze({
  textMaxChars: 200,
  maxCandidates: 3,
  maxOutputChars: 4096,
  maxTokens: 800,
  timeoutMs: 55_000,
  defaultPageSize: 20,
  maxPageSize: 50,
  idMaxChars: 128,
} as const);

export interface CompanionSummaryCandidate {
  readonly id: string;
  readonly ownerId: string;
  readonly threadId: string;
  readonly sourceSummaryId: string;
  readonly sourceSummaryVersion: number;
  readonly kind: CompanionSummaryCandidateKind;
  readonly text: string;
  readonly dedupeKey: string;
  readonly proposedAt: string;
  readonly reviewStatus: CompanionSummaryCandidateReviewStatus;
  readonly reviewedAt: string | null;
  readonly acceptedRecordId: string | null;
  readonly invalidReason: CompanionSummaryCandidateInvalidReason | null;
}

/**
 * Owner-facing read projection. The source fields are joined from the immutable summary row and
 * are never stored on the candidate. No owner id, dedupe key or internal SQL fields leak.
 */
export interface CompanionSummaryCandidateView {
  readonly id: string;
  /** The thread this candidate belongs to (id only; not prose). */
  readonly threadId: string;
  readonly kind: CompanionSummaryCandidateKind;
  readonly text: string;
  readonly proposedAt: string;
  readonly sourceSummaryId: string;
  readonly sourceSummaryVersion: number;
  readonly sourceCoveredStartSeq: number;
  readonly sourceCoveredEndSeq: number;
  readonly sourceMessageIds: readonly string[];
}

export type CompanionSummaryCandidateErrorCode =
  | "CANDIDATE_INVALID"
  | "CANDIDATE_NOT_FOUND"
  | "CANDIDATE_THREAD_NOT_FOUND"
  | "CANDIDATE_SOURCE_UNAVAILABLE"
  | "CANDIDATE_SOURCE_STALE"
  | "CANDIDATE_GENERATION_INVALID"
  | "CANDIDATE_MODEL_UNAVAILABLE"
  | "CANDIDATE_GENERATION_FAILED"
  | "CANDIDATE_STORAGE_FAILED"
  | "CANDIDATE_CONFLICT"
  | "COMPANION_SUMMARY_CANDIDATE_DISABLED"
  | "COMPANION_SUMMARY_CANDIDATE_ERROR";

const ERROR_MESSAGES: Readonly<Record<CompanionSummaryCandidateErrorCode, string>> = Object.freeze({
  CANDIDATE_INVALID: "候选请求无效。",
  CANDIDATE_NOT_FOUND: "候选不存在或已被处理。",
  CANDIDATE_THREAD_NOT_FOUND: "对话不存在或已被移除。",
  CANDIDATE_SOURCE_UNAVAILABLE: "当前没有可用的对话摘要，不能提取候选。",
  CANDIDATE_SOURCE_STALE: "摘要已变化，本次候选已丢弃。",
  CANDIDATE_GENERATION_INVALID: "候选生成结果格式无效，未保存任何候选。",
  CANDIDATE_MODEL_UNAVAILABLE: "当前没有可用的对话模型，未提取候选。",
  CANDIDATE_GENERATION_FAILED: "候选提取失败，未保存任何候选。",
  CANDIDATE_STORAGE_FAILED: "候选读取或保存失败，未保存任何候选。",
  CANDIDATE_CONFLICT: "候选状态已变化，请刷新后重试。",
  COMPANION_SUMMARY_CANDIDATE_DISABLED: "候选功能未启用。",
  COMPANION_SUMMARY_CANDIDATE_ERROR: "此次候选操作未完成，请稍后重试。",
});

export function companionSummaryCandidateErrorMessage(code: string): string {
  return ERROR_MESSAGES[code as CompanionSummaryCandidateErrorCode]
    ?? ERROR_MESSAGES.COMPANION_SUMMARY_CANDIDATE_ERROR;
}

export function companionSummaryCandidateErrorStatus(code: string): number {
  switch (code) {
    case "CANDIDATE_INVALID":
      return 400;
    case "CANDIDATE_NOT_FOUND":
    case "CANDIDATE_THREAD_NOT_FOUND":
    case "COMPANION_SUMMARY_CANDIDATE_DISABLED":
      return 404;
    case "CANDIDATE_SOURCE_UNAVAILABLE":
    case "CANDIDATE_SOURCE_STALE":
    case "CANDIDATE_CONFLICT":
      return 409;
    case "CANDIDATE_MODEL_UNAVAILABLE":
      return 503;
    case "CANDIDATE_GENERATION_INVALID":
    case "CANDIDATE_GENERATION_FAILED":
      return 502;
    default:
      return 500;
  }
}

export class CompanionSummaryCandidateError extends Error {
  readonly code: CompanionSummaryCandidateErrorCode;
  readonly detail?: Readonly<Record<string, unknown>>;

  constructor(
    code: CompanionSummaryCandidateErrorCode,
    message?: string,
    detail?: Readonly<Record<string, unknown>>,
  ) {
    super(message ?? companionSummaryCandidateErrorMessage(code));
    this.name = "CompanionSummaryCandidateError";
    this.code = code;
    this.detail = detail;
  }
}

/**
 * Canonical text for the candidate dedupe key: Unicode NFKC, every whitespace run collapsed to
 * one ASCII space, then trimmed. The same function is applied to ordinary record text before
 * the "same text already a current record" check, so the rule is independent of SQL collation.
 */
export function normalizeSummaryCandidateText(text: string): string {
  return text.normalize("NFKC").replace(/\s+/g, " ").trim();
}

/** `sha256("summary-candidate" + NUL + normalize(text))` as 64 lowercase hex. */
export function summaryCandidateDedupeKey(text: string): string {
  return sha256Hex(`summary-candidate\u0000${normalizeSummaryCandidateText(text)}`);
}

/** Any C0/C1 control (including newline/tab), bidi override/isolate, zero-width/BOM, line sep. */
export const UNSAFE_CANDIDATE_TEXT =
  /[\u0000-\u001F\u007F-\u009F\u061C\u200B-\u200F\u2028\u2029\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/u;

/** True when text is a string that survives the candidate text contract after trimming. */
export function canonicalSummaryCandidateText(value: unknown): string | null {
  if (typeof value !== "string" || !value.isWellFormed()) return null;
  const text = value.trim();
  if (text.length === 0) return null;
  if (UNSAFE_CANDIDATE_TEXT.test(text)) return null;
  let count = 0;
  for (const _ of text) count += 1;
  if (count > COMPANION_SUMMARY_CANDIDATE_LIMITS.textMaxChars) return null;
  return text;
}
