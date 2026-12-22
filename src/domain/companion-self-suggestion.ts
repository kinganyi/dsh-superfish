/**
 * Companion self-revision suggestion contracts (control database, migration 0039 / v54).
 *
 * A self suggestion is an untrusted, host-generated proposal extracted from one active thread
 * summary plus the current self content. It is NOT a revision: it lives in its own side table,
 * never enters the model context, recall FTS, pending proposals or any permission surface.
 * Only an explicit owner `accept` creates an INERT owner draft through the existing
 * `CompanionSelfStore.createOwnerRevision({activate:false})` in the same transaction.
 */
import { sha256Hex } from "./hashing.ts";
import type { CompanionSelfContent } from "./companion-self.ts";

export const COMPANION_SELF_SUGGESTION_REVIEW_STATUSES = Object.freeze([
  "pending",
  "accepted",
  "dismissed",
  "invalid",
] as const);
export type CompanionSelfSuggestionReviewStatus =
  (typeof COMPANION_SELF_SUGGESTION_REVIEW_STATUSES)[number];

export const COMPANION_SELF_SUGGESTION_INVALID_REASONS = Object.freeze([
  "source_summary_superseded",
  "source_summary_stale",
  "source_summary_forgotten",
  "source_summary_missing",
  "active_self_changed",
] as const);
export type CompanionSelfSuggestionInvalidReason =
  (typeof COMPANION_SELF_SUGGESTION_INVALID_REASONS)[number];

export const COMPANION_SELF_SUGGESTION_LIMITS = Object.freeze({
  maxCandidates: 1,
  maxOutputChars: 12_000,
  maxTokens: 4096,
  timeoutMs: 55_000,
  reasonMaxChars: 200,
  defaultPageSize: 20,
  maxPageSize: 50,
  idMaxChars: 128,
} as const);

export interface CompanionSelfSuggestion {
  readonly id: string;
  readonly companionId: string;
  readonly sourceThreadId: string;
  readonly sourceSummaryId: string;
  readonly sourceSummaryVersion: number;
  readonly baseActiveRevisionId: string | null;
  readonly baseActiveRevisionVersion: number | null;
  readonly content: CompanionSelfContent;
  readonly reason: string;
  readonly dedupeKey: string;
  readonly proposedAt: string;
  readonly reviewStatus: CompanionSelfSuggestionReviewStatus;
  readonly reviewedAt: string | null;
  readonly acceptedRevisionId: string | null;
  readonly invalidReason: CompanionSelfSuggestionInvalidReason | null;
}

/**
 * Owner-facing read projection. The source fields are joined from the immutable summary row and
 * are never stored on the suggestion. No companion id, dedupe key or internal SQL fields leak.
 */
export interface CompanionSelfSuggestionView {
  readonly id: string;
  readonly content: CompanionSelfContent;
  readonly reason: string;
  readonly proposedAt: string;
  readonly sourceThreadId: string;
  readonly sourceSummaryId: string;
  readonly sourceSummaryVersion: number;
  readonly sourceCoveredStartSeq: number;
  readonly sourceCoveredEndSeq: number;
  readonly sourceMessageIds: readonly string[];
}

export type CompanionSelfSuggestionErrorCode =
  | "SELF_SUGGESTION_INVALID"
  | "SELF_SUGGESTION_NOT_FOUND"
  | "SELF_SUGGESTION_THREAD_NOT_FOUND"
  | "SELF_SUGGESTION_SOURCE_UNAVAILABLE"
  | "SELF_SUGGESTION_SOURCE_STALE"
  | "SELF_SUGGESTION_CONFLICT"
  | "SELF_SUGGESTION_GENERATION_INVALID"
  | "SELF_SUGGESTION_GENERATION_FAILED"
  | "SELF_SUGGESTION_MODEL_UNAVAILABLE"
  | "SELF_SUGGESTION_STORAGE_FAILED"
  | "COMPANION_SELF_SUGGESTION_DISABLED"
  | "COMPANION_SELF_SUGGESTION_ERROR";

const ERROR_MESSAGES: Readonly<Record<CompanionSelfSuggestionErrorCode, string>> = Object.freeze({
  SELF_SUGGESTION_INVALID: "自我修订候选请求无效。",
  SELF_SUGGESTION_NOT_FOUND: "自我修订候选不存在或已被处理。",
  SELF_SUGGESTION_THREAD_NOT_FOUND: "对话不存在或已被移除。",
  SELF_SUGGESTION_SOURCE_UNAVAILABLE: "当前没有可用的对话摘要，不能提取自我修订候选。",
  SELF_SUGGESTION_SOURCE_STALE: "摘要已变化，本次自我修订候选已丢弃。",
  SELF_SUGGESTION_CONFLICT: "自我修订候选状态已变化，请刷新后重试。",
  SELF_SUGGESTION_GENERATION_INVALID: "自我修订候选生成结果格式无效，未保存任何候选。",
  SELF_SUGGESTION_GENERATION_FAILED: "自我修订候选提取失败，未保存任何候选。",
  SELF_SUGGESTION_MODEL_UNAVAILABLE: "当前没有可用的对话模型，未提取自我修订候选。",
  SELF_SUGGESTION_STORAGE_FAILED: "自我修订候选读取或保存失败，未保存任何候选。",
  COMPANION_SELF_SUGGESTION_DISABLED: "自我修订候选功能未启用。",
  COMPANION_SELF_SUGGESTION_ERROR: "此次自我修订候选操作未完成，请稍后重试。",
});

export function companionSelfSuggestionErrorMessage(code: string): string {
  return ERROR_MESSAGES[code as CompanionSelfSuggestionErrorCode]
    ?? ERROR_MESSAGES.COMPANION_SELF_SUGGESTION_ERROR;
}

export function companionSelfSuggestionErrorStatus(code: string): number {
  switch (code) {
    case "SELF_SUGGESTION_INVALID":
      return 400;
    case "SELF_SUGGESTION_NOT_FOUND":
    case "SELF_SUGGESTION_THREAD_NOT_FOUND":
    case "COMPANION_SELF_SUGGESTION_DISABLED":
      return 404;
    case "SELF_SUGGESTION_SOURCE_UNAVAILABLE":
    case "SELF_SUGGESTION_SOURCE_STALE":
    case "SELF_SUGGESTION_CONFLICT":
      return 409;
    case "SELF_SUGGESTION_MODEL_UNAVAILABLE":
      return 503;
    case "SELF_SUGGESTION_GENERATION_INVALID":
    case "SELF_SUGGESTION_GENERATION_FAILED":
      return 502;
    default:
      return 500;
  }
}

export class CompanionSelfSuggestionError extends Error {
  readonly code: CompanionSelfSuggestionErrorCode;
  readonly detail?: Readonly<Record<string, unknown>>;

  constructor(
    code: CompanionSelfSuggestionErrorCode,
    message?: string,
    detail?: Readonly<Record<string, unknown>>,
  ) {
    super(message ?? companionSelfSuggestionErrorMessage(code));
    this.name = "CompanionSelfSuggestionError";
    this.code = code;
    this.detail = detail;
  }
}

/** Any C0/C1 control (including newline/tab), bidi override/isolate, zero-width/BOM, line sep. */
export const UNSAFE_SELF_SUGGESTION_TEXT =
  /[\u0000-\u001F\u007F-\u009F\u061C\u200B-\u200F\u2028\u2029\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/u;

export const COMPANION_SELF_SUGGESTION_CONTENT_KEYS = Object.freeze([
  "expression",
  "personality",
  "workPrinciples",
  "relationshipBoundaries",
] as const);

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

function canonicalField(value: unknown, max: number): string | null {
  if (typeof value !== "string" || !value.isWellFormed()) return null;
  const text = value.trim();
  if (text.length === 0) return null;
  if (UNSAFE_SELF_SUGGESTION_TEXT.test(text)) return null;
  if (codePointLength(text) > max) return null;
  return text;
}

/**
 * Canonical four-field content for a self suggestion: exact four keys, all non-empty strings
 * after trimming, per-field limits identical to CompanionSelfContent, total ≤ 4000 code points,
 * and no control/bidi/zero-width/newline characters. Returns null for any violation.
 */
export function canonicalSelfSuggestionContent(value: unknown): CompanionSelfContent | null {
  if (!isPlainRecord(value)) return null;
  const keys = Object.keys(value);
  if (keys.length !== 4
    || !COMPANION_SELF_SUGGESTION_CONTENT_KEYS.every((key) => Object.prototype.hasOwnProperty.call(value, key))) {
    return null;
  }
  const expression = canonicalField(value.expression, 1000);
  const personality = canonicalField(value.personality, 1000);
  const workPrinciples = canonicalField(value.workPrinciples, 2000);
  const relationshipBoundaries = canonicalField(value.relationshipBoundaries, 1000);
  if (expression === null || personality === null || workPrinciples === null || relationshipBoundaries === null) {
    return null;
  }
  if (codePointLength(expression) + codePointLength(personality)
    + codePointLength(workPrinciples) + codePointLength(relationshipBoundaries) > 4000) {
    return null;
  }
  return { expression, personality, workPrinciples, relationshipBoundaries };
}

/** A one-line, 1..200 code point reason: trimmed, no control/bidi/zero-width/newline. */
export function canonicalSelfSuggestionReason(value: unknown): string | null {
  return canonicalField(value, COMPANION_SELF_SUGGESTION_LIMITS.reasonMaxChars);
}

/** Unicode NFKC, whitespace runs collapsed to one ASCII space, trimmed. */
export function normalizeSelfSuggestionField(text: string): string {
  return text.normalize("NFKC").replace(/\s+/g, " ").trim();
}

/** `sha256("self-suggestion" + NUL + canonical JSON of the four normalized fields)` as hex. */
export function selfSuggestionDedupeKey(content: CompanionSelfContent): string {
  return sha256Hex(`self-suggestion\u0000${JSON.stringify([
    normalizeSelfSuggestionField(content.expression),
    normalizeSelfSuggestionField(content.personality),
    normalizeSelfSuggestionField(content.workPrinciples),
    normalizeSelfSuggestionField(content.relationshipBoundaries),
  ])}`);
}

export function companionSelfContentEquals(a: CompanionSelfContent, b: CompanionSelfContent): boolean {
  return normalizeSelfSuggestionField(a.expression) === normalizeSelfSuggestionField(b.expression)
    && normalizeSelfSuggestionField(a.personality) === normalizeSelfSuggestionField(b.personality)
    && normalizeSelfSuggestionField(a.workPrinciples) === normalizeSelfSuggestionField(b.workPrinciples)
    && normalizeSelfSuggestionField(a.relationshipBoundaries) === normalizeSelfSuggestionField(b.relationshipBoundaries);
}
