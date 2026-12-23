/**
 * Owner-only read client for Companion provenance and audit-ledger GET routes.
 *
 * These interfaces mirror the server response shapes structurally (no server imports) and
 * carry metadata only: ids, enum statuses, counts and timestamps. There is no write
 * function here — every helper sends a GET through the same-origin `fetchSuperfish`
 * transport (owner cookie stays the host's responsibility).
 */
import { fetchSuperfish, type FetchResult } from "../api.ts";

export const COMPANION_PROVENANCE_PATH = "/companion/provenance";
export const COMPANION_FORGET_AUDIT_PATH = "/companion/forget/audit";
export const COMPANION_MODEL_CALL_AUDIT_PATH = "/companion/model-call-audit";
export const COMPANION_AUDIT_LIMIT = 50;
const READ_TIMEOUT_MS = 15_000;

export type CompanionProvenanceNodeKind =
  | "record"
  | "message"
  | "thread_summary"
  | "core_memory"
  | "self_revision"
  | "summary_candidate"
  | "self_suggestion";

export interface CompanionProvenanceNode {
  readonly kind: CompanionProvenanceNodeKind;
  readonly id: string;
  readonly status: string | null;
  readonly via: string;
}

export interface CompanionProvenanceEdge {
  readonly fromKind: CompanionProvenanceNodeKind;
  readonly fromId: string;
  readonly toKind: CompanionProvenanceNodeKind;
  readonly toId: string;
  readonly via: string;
}

export interface CompanionProvenanceRecordMeta {
  readonly id: string;
  readonly kind: string;
  readonly version: number;
  readonly messageId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly versionCount: number;
}

export interface CompanionProvenanceForgottenMessage {
  readonly messageId: string;
  readonly forgottenAt: string;
}

export interface CompanionProvenanceStaleSummary {
  readonly summaryId: string;
  readonly threadId: string;
  readonly version: number;
  readonly status: string;
}

export interface CompanionProvenanceSelfTaint {
  readonly revisionId: string;
  readonly taintedAt: string;
  readonly revisionStatus: string | null;
}

export interface CompanionProvenanceAcceptedCandidateLink {
  readonly candidateId: string;
  readonly recordId: string;
  readonly threadId: string;
  readonly sourceSummaryId: string;
  readonly sourceSummaryVersion: number;
  readonly reviewedAt: string | null;
}

export interface CompanionProvenanceAcceptedSuggestionLink {
  readonly suggestionId: string;
  readonly acceptedRevisionId: string;
  readonly sourceThreadId: string;
  readonly sourceSummaryId: string;
  readonly sourceSummaryVersion: number;
  readonly reviewedAt: string | null;
}

export interface CompanionProvenanceCounts {
  readonly nodes: number;
  readonly edges: number;
  readonly byKind: Readonly<Record<CompanionProvenanceNodeKind, number>>;
  readonly forgottenMessages: number;
  readonly staleSummaries: number;
  readonly selfTaints: number;
  readonly forgetAudits: number;
  readonly acceptedCandidateLinks: number;
  readonly acceptedSuggestionLinks: number;
}

/** Metadata-only view: there is no text/prose field in this DTO and none is displayed. */
export interface CompanionProvenanceViewResult {
  readonly recordId: string;
  readonly record: CompanionProvenanceRecordMeta | null;
  readonly forgottenMessages: readonly CompanionProvenanceForgottenMessage[];
  readonly staleSummaries: readonly CompanionProvenanceStaleSummary[];
  readonly selfTaints: readonly CompanionProvenanceSelfTaint[];
  readonly forgetAudits: readonly CompanionForgetAuditRecord[];
  readonly acceptedCandidateLinks: readonly CompanionProvenanceAcceptedCandidateLink[];
  readonly acceptedSuggestionLinks: readonly CompanionProvenanceAcceptedSuggestionLink[];
  readonly nodes: readonly CompanionProvenanceNode[];
  readonly edges: readonly CompanionProvenanceEdge[];
  readonly counts: CompanionProvenanceCounts;
  readonly truncated: boolean;
}

export type CompanionForgetAuditOutcome = "ok" | "partial" | "failed";

export interface CompanionForgetAuditThreadRef {
  readonly threadId: string;
  readonly summaryId?: string;
  readonly version?: number;
}

export interface CompanionForgetAuditRecord {
  readonly seq: number;
  readonly auditId: string;
  readonly at: string;
  readonly recordId: string;
  readonly recordKind: "memory" | "commitment" | "reflection" | "origin" | null;
  readonly outcome: CompanionForgetAuditOutcome;
  readonly errorCode: string | null;
  readonly stage: string | null;
  readonly rolledBack: boolean;
  readonly deleted: boolean;
  readonly partial: boolean;
  readonly retiredCoreMemoryIds: readonly string[];
  readonly rejectedCoreMemoryProposalIds: readonly string[];
  readonly forgottenMessageIds: readonly string[];
  readonly taintedSelfRevisionIds: readonly string[];
  readonly invalidatedThreads: readonly CompanionForgetAuditThreadRef[];
  readonly invalidatedSummaryCandidateCount: number;
  readonly invalidatedSelfSuggestionCount: number;
  readonly warnings: readonly string[];
}

export interface CompanionForgetAuditPage {
  readonly items: readonly CompanionForgetAuditRecord[];
  readonly count: number;
}

/** The exact 17-field model-call audit whitelist from the host route. No prompt/reply text. */
export interface CompanionModelCallAuditItem {
  readonly callId: string;
  readonly sourceKind: string;
  readonly sourceId: string | null;
  readonly threadId: string;
  readonly provider: string;
  readonly model: string;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly durationMs: number | null;
  readonly outcome: string;
  readonly finishKind: string | null;
  readonly errorCode: string | null;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly cacheReadTokens: number | null;
  readonly cacheWriteTokens: number | null;
  readonly reasoningTokens: number | null;
}

export interface CompanionModelCallAuditPage {
  readonly items: readonly CompanionModelCallAuditItem[];
  readonly count: number;
}

export interface CompanionModelCallAuditQuery {
  readonly limit?: number;
  readonly sourceKind?: string;
  readonly outcome?: string;
  readonly threadId?: string;
}

/** A 404 (route absent because Companion V2 is off, or no such record) is a quiet state. */
export function isCompanionReadUnavailable(result: FetchResult<unknown>): boolean {
  if (result.ok) return false;
  return result.code === "HTTP_404" || result.code === "PROVENANCE_NOT_FOUND" || /(?:^|_)NOT_FOUND$/.test(result.code);
}

export async function fetchCompanionProvenance(
  recordId: string,
  signal?: AbortSignal,
): Promise<FetchResult<CompanionProvenanceViewResult>> {
  return fetchSuperfish<CompanionProvenanceViewResult>(
    `${COMPANION_PROVENANCE_PATH}?recordId=${encodeURIComponent(recordId)}`,
    { timeoutMs: READ_TIMEOUT_MS, ...(signal !== undefined ? { signal } : {}) },
  );
}

export async function fetchCompanionForgetAudit(
  limit: number = COMPANION_AUDIT_LIMIT,
  signal?: AbortSignal,
): Promise<FetchResult<CompanionForgetAuditPage>> {
  return fetchSuperfish<CompanionForgetAuditPage>(`${COMPANION_FORGET_AUDIT_PATH}?limit=${limit}`, {
    timeoutMs: READ_TIMEOUT_MS,
    ...(signal !== undefined ? { signal } : {}),
  });
}

export async function fetchCompanionModelCallAudit(
  query: CompanionModelCallAuditQuery = {},
  signal?: AbortSignal,
): Promise<FetchResult<CompanionModelCallAuditPage>> {
  const params = new URLSearchParams({
    limit: String(query.limit ?? COMPANION_AUDIT_LIMIT),
    ...(query.sourceKind ? { sourceKind: query.sourceKind } : {}),
    ...(query.outcome ? { outcome: query.outcome } : {}),
    ...(query.threadId ? { threadId: query.threadId } : {}),
  });
  return fetchSuperfish<CompanionModelCallAuditPage>(`${COMPANION_MODEL_CALL_AUDIT_PATH}?${params.toString()}`, {
    timeoutMs: READ_TIMEOUT_MS,
    ...(signal !== undefined ? { signal } : {}),
  });
}
