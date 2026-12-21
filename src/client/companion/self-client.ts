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
