/**
 * Pure Owner-attention summary for the project page header and the 「需要你处理」 panel
 * (`src/client/pages/projects/projectAttention.ts`).
 *
 * The header count and the KR overview counters must never disagree: proposed KR proposals
 * (and legacy KR rows waiting for Owner re-review) are Owner actions too.
 */

export interface OwnerAttentionTicketLike {
  readonly status: string;
}

export interface OwnerAttentionProposalLike {
  readonly status: string;
}

export interface OwnerAttentionKrLike {
  readonly lifecycle?: string | null;
  readonly openProposalCount?: number;
}

export interface OwnerAttentionSummary {
  readonly openTickets: number;
  readonly pendingGoalProposals: number;
  readonly pendingKrProposals: number;
  readonly pendingLegacyKrs: number;
  /** Actionable Owner work: open tickets + goal drafts + proposed KRs + legacy KR reviews. */
  readonly total: number;
}

const OPEN_TICKET_STATUSES: ReadonlySet<string> = new Set([
  "awaiting_human",
  "escalated_to_pm",
  "routed_to_leader",
]);

export function summarizeOwnerAttention(input: {
  readonly tickets?: readonly OwnerAttentionTicketLike[] | null;
  readonly goalProposals?: readonly OwnerAttentionProposalLike[] | null;
  readonly krProposals?: readonly OwnerAttentionProposalLike[] | null;
  readonly keyResults?: readonly OwnerAttentionKrLike[] | null;
}): OwnerAttentionSummary {
  const openTickets = (input.tickets ?? []).filter((t) => OPEN_TICKET_STATUSES.has(t.status)).length;
  const pendingGoalProposals = (input.goalProposals ?? []).filter((g) => g.status === "proposed").length;
  const keyResults = input.keyResults ?? [];
  // Older hosts do not send `krProposals`: fall back to the per-KR open proposal counter.
  const pendingKrProposals =
    input.krProposals !== undefined && input.krProposals !== null
      ? input.krProposals.filter((p) => p.status === "proposed").length
      : keyResults.reduce(
          (sum, kr) => sum + (typeof kr.openProposalCount === "number" ? kr.openProposalCount : 0),
          0,
        );
  const pendingLegacyKrs = keyResults.filter((kr) => kr.lifecycle === "legacy_unreviewed").length;
  return {
    openTickets,
    pendingGoalProposals,
    pendingKrProposals,
    pendingLegacyKrs,
    total: openTickets + pendingGoalProposals + pendingKrProposals + pendingLegacyKrs,
  };
}
