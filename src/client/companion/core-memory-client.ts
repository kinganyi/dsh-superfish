import type {
  CompanionCoreMemoryAuthorKind,
  CompanionCoreMemoryCategory,
  CompanionCoreMemoryStatus,
} from "../../domain/companion-core-memory.ts";
import { fetchSuperfish, jsonRequestInit, type FetchResult } from "../api.ts";

/**
 * Safe entry DTO mirrored from GET /companion/core-memory. It deliberately has no ownerId or
 * internal column; the only binding fields come from `snapshot.binding`.
 */
export interface CoreMemoryEntryDto {
  readonly id: string;
  readonly category: CompanionCoreMemoryCategory;
  readonly text: string;
  readonly sourceRefs: readonly string[];
  readonly authorKind: CompanionCoreMemoryAuthorKind;
  readonly proposedBy: string;
  readonly approvedBy: string | null;
  readonly status: CompanionCoreMemoryStatus;
  readonly version: number;
  readonly supersedesId: string | null;
  readonly decisionNote: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly activatedAt: string | null;
  readonly retiredAt: string | null;
}

export interface CoreMemoryLimitsDto {
  readonly textMaxChars: number;
  readonly maxActiveEntries: number;
  readonly maxActiveTextChars: number;
  readonly maxPendingProposals: number;
  readonly maxSourceRefs: number;
  readonly maxSourceRefChars: number;
  readonly maxDecisionNoteChars: number;
  readonly maxPageSize: number;
  readonly maxHistoryPageSize: number;
  readonly used: {
    readonly activeEntries: number;
    readonly activeChars: number;
    readonly pendingProposals: number;
  };
}

export interface CoreMemoryBindingDto {
  readonly ownerId: string;
  readonly companionId: string;
  readonly boundAt: string;
}

export interface CoreMemorySnapshotDto {
  readonly active: readonly CoreMemoryEntryDto[];
  readonly pending: readonly CoreMemoryEntryDto[];
  readonly history: readonly CoreMemoryEntryDto[];
  readonly historyPage: {
    readonly limit: number;
    readonly offset: number;
    readonly total: number;
    readonly hasMore: boolean;
  };
  readonly limits: CoreMemoryLimitsDto;
  readonly binding: CoreMemoryBindingDto;
}

export type CoreMemoryCapabilityActionDto = "proposal.confirm" | "proposal.dismiss";

export interface IssuedCoreMemoryCapabilityDto {
  readonly capabilityId: string;
  /** Plaintext is returned only here; keep it in a local variable and never store/log it. */
  readonly token: string;
  readonly expiresAt: string;
  readonly action: CoreMemoryCapabilityActionDto;
  readonly target: Readonly<{ readonly kind: "proposal"; readonly id: string; readonly revision: string }>;
}

export interface CoreMemoryActResultDto {
  readonly capabilityId: string;
  readonly action: CoreMemoryCapabilityActionDto;
  readonly entry: CoreMemoryEntryDto;
}

export function fetchCoreMemorySnapshot(options: {
  readonly limit?: number;
  readonly offset?: number;
} = {}): Promise<FetchResult<CoreMemorySnapshotDto>> {
  const query = new URLSearchParams();
  if (options.limit !== undefined) query.set("limit", String(options.limit));
  if (options.offset !== undefined) query.set("offset", String(options.offset));
  const qs = query.toString();
  const suffix = qs.length > 0 ? `?${qs}` : "";
  return fetchSuperfish<CoreMemorySnapshotDto>(`/companion/core-memory${suffix}`, { timeoutMs: 15_000 });
}

export function createCoreMemoryEntry(body: {
  readonly category: CompanionCoreMemoryCategory;
  readonly text: string;
  readonly sourceRefs?: readonly string[];
}): Promise<FetchResult<CoreMemoryEntryDto>> {
  return fetchSuperfish<CoreMemoryEntryDto>("/companion/core-memory/owner/create", {
    ...jsonRequestInit(body),
    timeoutMs: 15_000,
  });
}

export function replaceCoreMemoryEntry(body: {
  readonly supersedesId: string;
  readonly category: CompanionCoreMemoryCategory;
  readonly text: string;
  readonly sourceRefs?: readonly string[];
}): Promise<FetchResult<CoreMemoryEntryDto>> {
  return fetchSuperfish<CoreMemoryEntryDto>("/companion/core-memory/owner/replace", {
    ...jsonRequestInit(body),
    timeoutMs: 15_000,
  });
}

export function retireCoreMemoryEntry(body: {
  readonly id: string;
  readonly note?: string;
}): Promise<FetchResult<CoreMemoryEntryDto>> {
  return fetchSuperfish<CoreMemoryEntryDto>("/companion/core-memory/owner/retire", {
    ...jsonRequestInit(body),
    timeoutMs: 15_000,
  });
}

export function issueCoreMemoryCapability(body: {
  readonly action: CoreMemoryCapabilityActionDto;
  readonly targetId: string;
  readonly targetRevision: number;
  readonly supersedesId?: string;
  readonly ttlSeconds?: number;
}): Promise<FetchResult<IssuedCoreMemoryCapabilityDto>> {
  return fetchSuperfish<IssuedCoreMemoryCapabilityDto>("/companion/core-memory/capabilities/issue", {
    ...jsonRequestInit(body),
    timeoutMs: 15_000,
  });
}

export function actCoreMemoryCapability(body: {
  readonly capabilityToken: string;
  readonly action: CoreMemoryCapabilityActionDto;
  readonly targetId: string;
  readonly targetRevision: string;
  readonly supersedesId?: string;
  readonly note?: string;
}): Promise<FetchResult<CoreMemoryActResultDto>> {
  return fetchSuperfish<CoreMemoryActResultDto>("/companion/core-memory/capabilities/act", {
    ...jsonRequestInit(body),
    timeoutMs: 15_000,
  });
}
