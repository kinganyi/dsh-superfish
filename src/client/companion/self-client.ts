import type {
  CompanionConstitution,
  CompanionSelfContent,
  CompanionSelfEffective,
  CompanionSelfRevision,
} from "../../domain/companion-self.ts";
import { fetchSuperfish, jsonRequestInit, type FetchResult } from "../api.ts";

/** Mirrors the safe GET /companion/self projection. No token or hash field exists on this DTO. */
export interface CompanionSelfSnapshotDto {
  readonly identity: { readonly id: string; readonly createdAt: string; readonly ownerId: string };
  readonly constitution: CompanionConstitution;
  readonly activeRevision: CompanionSelfRevision | null;
  readonly activeRevisionId: string | null;
  readonly activeVersion: number | null;
  readonly headRevision: number;
  readonly effective: CompanionSelfEffective;
  readonly revisions: readonly CompanionSelfRevision[];
  readonly pendingDrafts: readonly CompanionSelfRevision[];
  readonly pendingProposals: readonly CompanionSelfRevision[];
  readonly capabilities: readonly string[];
  readonly fieldLimits: Readonly<Record<string, number>>;
}

export type CompanionSelfCapabilityActionDto =
  | "self_revision.activate"
  | "self_revision.propose_approve"
  | "self_revision.reject"
  | "self_revision.rollback";

export interface IssuedCompanionSelfCapabilityDto {
  readonly capabilityId: string;
  /** Plaintext is returned only here; keep it in a local variable and never store/log it. */
  readonly token: string;
  readonly expiresAt: string;
  readonly action: CompanionSelfCapabilityActionDto;
  readonly target: Readonly<{ readonly kind: "self_revision"; readonly id: string; readonly revision: string }>;
}

export interface CompanionSelfActResultDto {
  readonly capabilityId: string;
  readonly action: CompanionSelfCapabilityActionDto;
  readonly revision: CompanionSelfRevision;
}

export function fetchCompanionSelf(): Promise<FetchResult<CompanionSelfSnapshotDto>> {
  return fetchSuperfish<CompanionSelfSnapshotDto>("/companion/self", { timeoutMs: 15_000 });
}

export function createCompanionSelfDraft(body: {
  readonly content: CompanionSelfContent;
  readonly expectedHeadRevision: number;
  readonly note?: string;
}): Promise<FetchResult<CompanionSelfRevision>> {
  return fetchSuperfish<CompanionSelfRevision>("/companion/self/drafts", {
    ...jsonRequestInit(body),
    timeoutMs: 15_000,
  });
}

export function issueCompanionSelfCapability(body: {
  readonly action: CompanionSelfCapabilityActionDto;
  readonly targetId: string;
  readonly targetRevision: number;
}): Promise<FetchResult<IssuedCompanionSelfCapabilityDto>> {
  return fetchSuperfish<IssuedCompanionSelfCapabilityDto>("/companion/self/capabilities/issue", {
    ...jsonRequestInit(body),
    timeoutMs: 15_000,
  });
}

export function actCompanionSelfCapability(body: {
  readonly capabilityToken: string;
  readonly action: CompanionSelfCapabilityActionDto;
  readonly targetId: string;
  readonly targetRevision: string;
  readonly note?: string;
}): Promise<FetchResult<CompanionSelfActResultDto>> {
  return fetchSuperfish<CompanionSelfActResultDto>("/companion/self/capabilities/act", {
    ...jsonRequestInit(body),
    timeoutMs: 15_000,
  });
}

// ── 她根据经历提出的自我修订候选 (Phase II P2 self growth, owner-manual only) ──────────

/** Owner-facing pending suggestion view. No id/hash/owner field exists on this DTO. */
export interface CompanionSelfSuggestionViewDto {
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

export interface CompanionSelfSuggestionListDto {
  readonly pendingCount: number;
  readonly items: readonly CompanionSelfSuggestionViewDto[];
}

export interface CompanionSelfSuggestionExtractDto {
  readonly created: number;
  readonly duplicatesSkipped: number;
  readonly items: readonly CompanionSelfSuggestionViewDto[];
  readonly skipped?: "busy";
}

export type CompanionSelfSuggestionReviewDto =
  | {
    readonly decision: "accepted";
    readonly suggestionId: string;
    readonly acceptedRevisionId: string;
    readonly revision: CompanionSelfRevision;
  }
  | { readonly decision: "dismissed"; readonly suggestionId: string; readonly reviewedAt: string };

/** `GET /companion/self/suggestions` — one read-only GET per Self open; never a model call. */
export function fetchCompanionSelfSuggestions(
  options: { readonly limit?: number } = {},
  signal?: AbortSignal,
): Promise<FetchResult<CompanionSelfSuggestionListDto>> {
  const query = new URLSearchParams({
    ...(options.limit !== undefined ? { limit: String(options.limit) } : {}),
  });
  const suffix = query.toString().length > 0 ? `?${query.toString()}` : "";
  return fetchSuperfish<CompanionSelfSuggestionListDto>(`/companion/self/suggestions${suffix}`, {
    method: "GET",
    signal,
    timeoutMs: 15_000,
  });
}

/** `POST /companion/self/suggestions/extract` — only an explicit owner click calls this. */
export function extractCompanionSelfSuggestions(
  threadId: string,
  signal?: AbortSignal,
): Promise<FetchResult<CompanionSelfSuggestionExtractDto>> {
  return fetchSuperfish<CompanionSelfSuggestionExtractDto>("/companion/self/suggestions/extract", {
    ...jsonRequestInit({ threadId }),
    signal,
    timeoutMs: 90_000,
  });
}

/** `POST /companion/self/suggestions/review` — owner accept (inert draft) or dismiss only. */
export function reviewCompanionSelfSuggestion(
  suggestionId: string,
  decision: "accept" | "dismiss",
  signal?: AbortSignal,
): Promise<FetchResult<CompanionSelfSuggestionReviewDto>> {
  return fetchSuperfish<CompanionSelfSuggestionReviewDto>("/companion/self/suggestions/review", {
    ...jsonRequestInit({ suggestionId, decision }),
    signal,
    timeoutMs: 20_000,
  });
}

const SELF_SUGGESTION_ERROR_TEXT: Readonly<Record<string, string>> = Object.freeze({
  SELF_SUGGESTION_INVALID: "自我修订候选状态已变化或请求无效，请刷新后重试。",
  SELF_SUGGESTION_NOT_FOUND: "自我修订候选不存在或已被处理。",
  SELF_SUGGESTION_THREAD_NOT_FOUND: "对话不存在或已被移除。",
  SELF_SUGGESTION_SOURCE_UNAVAILABLE: "当前没有可用的对话摘要，不能提取自我修订候选。",
  SELF_SUGGESTION_SOURCE_STALE: "摘要已变化，本次自我修订候选已丢弃。",
  SELF_SUGGESTION_CONFLICT: "自我修订候选状态已变化，请刷新后重试。",
  SELF_SUGGESTION_GENERATION_INVALID: "自我修订候选生成结果格式无效，未保存任何候选。",
  SELF_SUGGESTION_GENERATION_FAILED: "自我修订候选提取失败，请稍后重试。",
  SELF_SUGGESTION_MODEL_UNAVAILABLE: "当前没有可用的对话模型，未提取自我修订候选。",
  SELF_SUGGESTION_STORAGE_FAILED: "自我修订候选读取或保存失败，请稍后重试。",
  COMPANION_SELF_SUGGESTION_DISABLED: "自我修订候选功能未启用。",
  HTTP_400: "自我修订候选请求无效，请重试。",
  HTTP_403: "仅限主人查看和更新她的自我档案。",
  HTTP_404: "自我修订候选不存在或已被处理。",
  HTTP_409: "自我修订候选状态已变化，请刷新后重试。",
  HTTP_500: "自我修订候选操作没有完成，请稍后重试。",
  HTTP_502: "暂时无法完成自我修订候选请求，请稍后重试。",
  HTTP_503: "当前没有可用的对话模型，未提取自我修订候选。",
  HTTP_504: "自我修订候选请求超时，请稍后重试。",
  TIMEOUT: "自我修订候选请求超时，请稍后重试。",
  NETWORK_UNREACHABLE: "无法连接本地服务，请确认 DSH 正在运行后重试。",
});

/** Fixed, content-free copy for a failed self-suggestion request; server text never renders. */
export function companionSelfSuggestionErrorMessage(code?: string | null): string {
  if (code && Object.prototype.hasOwnProperty.call(SELF_SUGGESTION_ERROR_TEXT, code)) {
    return SELF_SUGGESTION_ERROR_TEXT[code]!;
  }
  return "自我修订候选操作没有完成，请稍后重试。";
}
