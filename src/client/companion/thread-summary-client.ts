import type {
  CompanionThreadSummaryGenerationKind,
  CompanionThreadSummaryStaleReason,
  CompanionThreadSummaryStatus,
} from "../../domain/companion-thread-summary.ts";
import { fetchSuperfish, jsonRequestInit, type FetchResult } from "../api.ts";

/**
 * Owner-only Companion thread-summary client (Phase 2 P2).
 *
 * Both calls are same-origin `/superfish/api` requests (owner cookie/session is enforced by
 * the host). Reading is a pure GET; only the explicit refresh POST can invoke a model and it
 * always sends `force: false` from this UI. No response body is ever treated as HTML.
 */
export const THREAD_SUMMARY_HISTORY_LIMIT = 10;
export const THREAD_SUMMARY_EMPTY_TEXT = "还没有对话摘要。摘要只用于工作上下文，不是事实记录。";
export const THREAD_SUMMARY_MODEL_NOTICE = "会调用当前对话模型，可能产生一次模型调用；只在你点击时执行。";
export const THREAD_SUMMARY_AUTO_POLICY_UNAVAILABLE_TEXT = "自动摘要不可用。";
export const THREAD_SUMMARY_AUTO_POLICY_CONFIRM_TEXT =
  "开启后，当对话新增消息达到阈值并冷却结束后，后台会自动调用当前对话模型生成/更新摘要，可能产生模型调用；只有你能开启/关闭。";
export const THREAD_SUMMARY_AUTO_LIMITS = Object.freeze({
  minNewMessages: Object.freeze({ min: 1, max: 50, default: 8 }),
  cooldownSeconds: Object.freeze({ min: 30, max: 86_400, default: 300 }),
} as const);

export interface ThreadSummaryAutoPolicyDto {
  readonly enabled: boolean;
  readonly minNewMessages: number;
  readonly cooldownSeconds: number;
  readonly version: number;
  readonly updatedAt?: string;
}

export interface ThreadSummaryAutoPolicySaveInput {
  readonly enabled: boolean;
  readonly minNewMessages: number;
  readonly cooldownSeconds: number;
  readonly expectedVersion: number;
}

export interface ThreadSummaryViewDto {
  readonly id: string;
  readonly threadId: string;
  readonly version: number;
  readonly coveredStartSeq: number;
  readonly coveredEndSeq: number;
  readonly sourceMessageIds: readonly string[];
  readonly text: string;
  readonly status: CompanionThreadSummaryStatus;
  readonly generationKind: CompanionThreadSummaryGenerationKind;
  readonly modelRunId: string | null;
  readonly createdAt: string;
  readonly activatedAt: string;
  readonly retiredAt: string | null;
  readonly staleReason: string | null;
}

export interface ThreadSummaryHistoryPageDto {
  readonly items: readonly ThreadSummaryViewDto[];
  readonly limit: number;
  readonly offset: number;
  readonly hasMore: boolean;
}

export interface ThreadSummaryLimitsDto {
  readonly textMaxChars: number;
  readonly maxSourceMessages: number;
  readonly historyDefaultLimit: number;
  readonly historyMaxLimit: number;
}

export interface ThreadSummarySnapshotDto {
  readonly threadId: string;
  readonly active: ThreadSummaryViewDto | null;
  readonly staleReason: CompanionThreadSummaryStaleReason | null;
  readonly current: ThreadSummaryViewDto | null;
  readonly history: ThreadSummaryHistoryPageDto;
  readonly limits: ThreadSummaryLimitsDto;
}

export interface ThreadSummaryRefreshResultDto {
  readonly summary: ThreadSummaryViewDto;
  readonly generated: boolean;
  readonly reason?: "up_to_date";
}

/** `GET /companion/thread-summary?threadId=…&limit=…&offset=…` — read-only, never model-backed. */
export function fetchThreadSummarySnapshot(
  threadId: string,
  options: { readonly limit?: number; readonly offset?: number } = {},
  signal?: AbortSignal,
): Promise<FetchResult<ThreadSummarySnapshotDto>> {
  const query = new URLSearchParams({
    threadId,
    ...(options.limit !== undefined ? { limit: String(options.limit) } : {}),
    ...(options.offset !== undefined ? { offset: String(options.offset) } : {}),
  });
  return fetchSuperfish<ThreadSummarySnapshotDto>(`/companion/thread-summary?${query.toString()}`, {
    method: "GET",
    signal,
    timeoutMs: 15_000,
  });
}

/**
 * `POST /companion/thread-summary/refresh` — manual only. `force` is always the boolean false:
 * stale/first summaries still roll forward on the host, while an up-to-date summary is a no-op.
 */
export function refreshThreadSummary(
  threadId: string,
  signal?: AbortSignal,
): Promise<FetchResult<ThreadSummaryRefreshResultDto>> {
  return fetchSuperfish<ThreadSummaryRefreshResultDto>("/companion/thread-summary/refresh", {
    ...jsonRequestInit({ threadId, force: false }),
    signal,
    timeoutMs: 90_000,
  });
}

/**
 * `GET /companion/thread-summary/auto-policy` — pure read of the owner opt-in policy. Missing
 * policy row returns disabled defaults (version 0); opening the sheet never enables or generates.
 */
export function fetchThreadSummaryAutoPolicy(
  signal?: AbortSignal,
): Promise<FetchResult<ThreadSummaryAutoPolicyDto>> {
  return fetchSuperfish<ThreadSummaryAutoPolicyDto>("/companion/thread-summary/auto-policy", {
    method: "GET",
    signal,
    timeoutMs: 15_000,
  });
}

/**
 * `POST /companion/thread-summary/auto-policy` — explicit owner save. The caller supplies only
 * the four whitelisted fields; enabling is only ever sent after a separate confirmation step.
 * This request configures policy and never itself generates a summary or calls a model.
 */
export function saveThreadSummaryAutoPolicy(
  input: ThreadSummaryAutoPolicySaveInput,
  signal?: AbortSignal,
): Promise<FetchResult<ThreadSummaryAutoPolicyDto>> {
  // Whitelist-copy so unexpected object properties can never be serialized to the host.
  const body: ThreadSummaryAutoPolicySaveInput = {
    enabled: input.enabled === true,
    minNewMessages: input.minNewMessages,
    cooldownSeconds: input.cooldownSeconds,
    expectedVersion: input.expectedVersion,
  };
  return fetchSuperfish<ThreadSummaryAutoPolicyDto>("/companion/thread-summary/auto-policy", {
    ...jsonRequestInit(body),
    signal,
    timeoutMs: 20_000,
  });
}

const SUMMARY_ERROR_TEXT: Readonly<Record<string, string>> = Object.freeze({
  OWNER_REQUIRED: "仅限主人查看和更新对话摘要。",
  FORBIDDEN: "仅限主人查看和更新对话摘要。",
  UNAUTHORIZED: "仅限主人查看和更新对话摘要。",
  THREAD_SUMMARY_FORBIDDEN: "仅限主人查看和更新对话摘要。",
  HTTP_401: "仅限主人查看和更新对话摘要。",
  HTTP_403: "仅限主人查看和更新对话摘要。",
  THREAD_SUMMARY_NOT_FOUND: "对话不存在或已被移除。",
  SUMMARY_THREAD_NOT_FOUND: "对话不存在，无法生成摘要。",
  NOT_FOUND: "对话不存在或已被移除。",
  HTTP_404: "对话不存在或已被移除。",
  COMPANION_THREAD_SUMMARY_DISABLED: "对话摘要功能未启用。",
  SUMMARY_INVALID: "摘要请求无效。",
  THREAD_SUMMARY_INVALID: "摘要请求无效。",
  HTTP_400: "摘要请求无效，请重试。",
  THREAD_SUMMARY_CONFLICT: "摘要状态已变化，请重试。",
  HTTP_409: "当前对话状态暂时无法生成摘要，请重试。",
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
  THREAD_SUMMARY_STORAGE_FAILED: "摘要读取或保存失败，未写入新版本。",
  COMPANION_THREAD_SUMMARY_ERROR: "此次对话摘要操作未完成，请稍后重试。",
  HTTP_429: "请求过于频繁，请稍后重试。",
  HTTP_500: "此次对话摘要操作未完成，请稍后重试。",
  HTTP_502: "暂时无法完成摘要请求，请稍后重试。",
  HTTP_503: "暂时无法完成摘要请求，请稍后重试。",
  HTTP_504: "暂时无法完成摘要请求，请稍后重试。",
  TIMEOUT: "摘要请求超时，请稍后重试。",
  NETWORK_UNREACHABLE: "无法连接本地服务，请确认 DSH 正在运行后重试。",
});

/**
 * Fixed, content-free copy for a failed summary request. The server/network `message` is never
 * rendered: only this whitelist (or the generic sentence) reaches the DOM.
 */
export function threadSummaryErrorMessage(code?: string | null): string {
  if (code && Object.prototype.hasOwnProperty.call(SUMMARY_ERROR_TEXT, code)) {
    return SUMMARY_ERROR_TEXT[code]!;
  }
  if (code && code.endsWith("_NOT_FOUND")) return "对话不存在或已被移除。";
  if (code && code.endsWith("_FORBIDDEN")) return "仅限主人查看和更新对话摘要。";
  return "对话摘要操作没有完成，请稍后重试。";
}

/** Friendly copy for the host's effective-stale reason token; never shows the raw token. */
export function threadSummaryStaleReasonText(reason: CompanionThreadSummaryStaleReason | string | null): string {
  if (!reason) return "";
  switch (reason) {
    case "thread_advanced":
      return "对话有新消息，旧摘要暂不参与下一轮回答。";
    case "empty_thread":
      return "对话当前没有消息，旧摘要暂不参与下一轮回答。";
    case "thread_missing":
      return "原对话已不存在，旧摘要暂不参与下一轮回答。";
    case "source_missing":
      return "旧摘要引用的来源消息已缺失，旧摘要暂不参与下一轮回答。";
    case "source_forgotten":
      return "旧摘要引用的来源消息已被遗忘，旧摘要暂不参与下一轮回答。";
    case "range_mismatch":
      return "旧摘要覆盖的消息范围已变化，旧摘要暂不参与下一轮回答。";
    case "corrupt":
      return "旧摘要未能通过校验，暂不参与下一轮回答。";
    default:
      return "旧摘要当前不可用，暂不参与下一轮回答。";
  }
}

const AUTO_POLICY_ERROR_TEXT: Readonly<Record<string, string>> = Object.freeze({
  POLICY_INVALID: "自动摘要设置无效，请检查新增消息条数与冷却时间。",
  HTTP_400: "自动摘要设置无效，请检查新增消息条数与冷却时间。",
  POLICY_CONFLICT: "自动摘要设置已变化，请刷新后重试。",
  HTTP_409: "自动摘要设置已变化，请刷新后重试。",
  OWNER_REQUIRED: "仅限主人设置自动摘要。",
  FORBIDDEN: "仅限主人设置自动摘要。",
  THREAD_SUMMARY_FORBIDDEN: "仅限主人设置自动摘要。",
  HTTP_401: "仅限主人设置自动摘要。",
  HTTP_403: "仅限主人设置自动摘要。",
  COMPANION_SUMMARY_AUTO_POLICY_DISABLED: "自动摘要不可用。",
  COMPANION_THREAD_SUMMARY_DISABLED: "自动摘要不可用。",
  HTTP_404: "自动摘要不可用。",
  HTTP_429: "请求过于频繁，请稍后重试。",
  TIMEOUT: "自动摘要设置请求超时，请稍后重试。",
  NETWORK_UNREACHABLE: "无法连接本地服务，请确认 DSH 正在运行后重试。",
});

/** Fixed, content-free copy for an auto-policy load/save failure; server text never reaches the DOM. */
export function threadSummaryAutoPolicyErrorMessage(code?: string | null): string {
  if (code && Object.prototype.hasOwnProperty.call(AUTO_POLICY_ERROR_TEXT, code)) {
    return AUTO_POLICY_ERROR_TEXT[code]!;
  }
  if (code && code.endsWith("_FORBIDDEN")) return "仅限主人设置自动摘要。";
  return "自动摘要设置没有完成，请稍后重试。";
}

// ── Summary candidates (owner-manual, pending only) ───────────────────────────────────────

export interface ThreadSummaryCandidateViewDto {
  readonly id: string;
  readonly kind: "memory" | "reflection";
  readonly text: string;
  readonly proposedAt: string;
  readonly sourceSummaryId: string;
  readonly sourceSummaryVersion: number;
  readonly sourceCoveredStartSeq: number;
  readonly sourceCoveredEndSeq: number;
  readonly sourceMessageIds: readonly string[];
}

export interface ThreadSummaryCandidateListDto {
  readonly threadId: string;
  readonly pendingCount: number;
  readonly items: readonly ThreadSummaryCandidateViewDto[];
}

export interface ThreadSummaryCandidateExtractDto {
  readonly created: number;
  readonly duplicatesSkipped: number;
  readonly items: readonly ThreadSummaryCandidateViewDto[];
  readonly skipped?: "busy";
}

export type ThreadSummaryCandidateReviewDto =
  | { readonly decision: "accepted"; readonly candidateId: string; readonly record: unknown }
  | { readonly decision: "rejected"; readonly candidateId: string; readonly reviewedAt: string };

/** `GET /companion/thread-summary/candidates` — pure read; never a model call. */
export function fetchThreadSummaryCandidates(
  threadId: string,
  options: { readonly limit?: number } = {},
  signal?: AbortSignal,
): Promise<FetchResult<ThreadSummaryCandidateListDto>> {
  const query = new URLSearchParams({
    threadId,
    ...(options.limit !== undefined ? { limit: String(options.limit) } : {}),
  });
  return fetchSuperfish<ThreadSummaryCandidateListDto>(`/companion/thread-summary/candidates?${query.toString()}`, {
    method: "GET",
    signal,
    timeoutMs: 15_000,
  });
}

/** `POST /companion/thread-summary/candidates/extract` — only an explicit owner click calls this. */
export function extractThreadSummaryCandidates(
  threadId: string,
  signal?: AbortSignal,
): Promise<FetchResult<ThreadSummaryCandidateExtractDto>> {
  return fetchSuperfish<ThreadSummaryCandidateExtractDto>("/companion/thread-summary/candidates/extract", {
    ...jsonRequestInit({ threadId }),
    signal,
    timeoutMs: 90_000,
  });
}

/** `POST /companion/thread-summary/candidates/review` — owner accept/reject; no text is retyped. */
export function reviewThreadSummaryCandidate(
  candidateId: string,
  decision: "accept" | "reject",
  signal?: AbortSignal,
): Promise<FetchResult<ThreadSummaryCandidateReviewDto>> {
  return fetchSuperfish<ThreadSummaryCandidateReviewDto>("/companion/thread-summary/candidates/review", {
    ...jsonRequestInit({ candidateId, decision }),
    signal,
    timeoutMs: 20_000,
  });
}

const CANDIDATE_ERROR_TEXT: Readonly<Record<string, string>> = Object.freeze({
  CANDIDATE_INVALID: "候选状态已变化或请求无效，请刷新后重试。",
  CANDIDATE_NOT_FOUND: "候选不存在或已被处理。",
  CANDIDATE_THREAD_NOT_FOUND: "对话不存在或已被移除。",
  CANDIDATE_SOURCE_UNAVAILABLE: "当前没有可用的对话摘要，不能提取候选。",
  CANDIDATE_SOURCE_STALE: "摘要已变化，本次候选已丢弃。",
  CANDIDATE_GENERATION_INVALID: "候选生成结果格式无效，未保存任何候选。",
  CANDIDATE_MODEL_UNAVAILABLE: "当前没有可用的对话模型，未提取候选。",
  CANDIDATE_GENERATION_FAILED: "候选提取失败，请稍后重试。",
  CANDIDATE_STORAGE_FAILED: "候选读取或保存失败，请稍后重试。",
  CANDIDATE_CONFLICT: "候选状态已变化，请刷新后重试。",
  COMPANION_SUMMARY_CANDIDATE_DISABLED: "候选功能未启用。",
  HTTP_400: "候选请求无效，请重试。",
  HTTP_403: "仅限主人查看和更新对话摘要。",
  HTTP_404: "候选不存在或已被处理。",
  HTTP_409: "候选状态已变化，请刷新后重试。",
  HTTP_500: "候选操作没有完成，请稍后重试。",
  HTTP_502: "暂时无法完成候选请求，请稍后重试。",
  HTTP_503: "当前没有可用的对话模型，未提取候选。",
  HTTP_504: "候选请求超时，请稍后重试。",
  TIMEOUT: "候选请求超时，请稍后重试。",
  NETWORK_UNREACHABLE: "无法连接本地服务，请确认 DSH 正在运行后重试。",
});

/** Fixed, content-free copy for a failed candidate request; server text is never rendered. */
export function threadSummaryCandidateErrorMessage(code?: string | null): string {
  if (code && Object.prototype.hasOwnProperty.call(CANDIDATE_ERROR_TEXT, code)) {
    return CANDIDATE_ERROR_TEXT[code]!;
  }
  return "候选操作没有完成，请稍后重试。";
}
