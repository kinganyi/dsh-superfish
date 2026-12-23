/**
 * Companion autonomy ProposalInbox service — owner-only list + triage for P5-A-0.
 *
 * `accept` records the owner's intent (`AutonomyDecision` fields on the proposal + an audit
 * row) and nothing else: it does NOT issue a grant, does not create a run, does not call any
 * handler or model. In this slice there is no execution coordinator at all. The only caller is
 * an owner-authenticated route; no owner id, actor or permissions are accepted from input.
 */
import {
  COMPANION_AUTONOMY_LIMITS,
  type CompanionAutonomyDecisionKind,
  type CompanionAutonomyProposalState,
  type CompanionAutonomyProposalView,
} from "../domain/companion-autonomy.ts";
import { errResult, okResult, type DomainResult } from "../domain/types.ts";
import {
  toCompanionAutonomyProposalView,
  type CompanionAutonomyStore,
} from "../storage/companion-autonomy-store.ts";

export interface CompanionAutonomyProposalInboxQuery {
  readonly limit?: number;
  readonly offset?: number;
  readonly state?: CompanionAutonomyProposalState;
}

export interface CompanionAutonomyProposalInboxPage {
  readonly total: number;
  readonly limit: number;
  readonly offset: number;
  readonly items: readonly CompanionAutonomyProposalView[];
}

export interface CompanionAutonomyDecisionInput {
  readonly expectedRevision: number;
  readonly confirm: true;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validDecisionInput(input: unknown): input is CompanionAutonomyDecisionInput {
  if (!isPlainRecord(input)) return false;
  const keys = Object.keys(input);
  if (keys.length !== 2 || !keys.includes("expectedRevision") || !keys.includes("confirm")) return false;
  if (typeof input.expectedRevision !== "number" || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1) return false;
  return input.confirm === true;
}

export class CompanionAutonomyProposalInboxService {
  private readonly store: CompanionAutonomyStore;

  constructor(store: CompanionAutonomyStore) {
    this.store = store;
  }

  list(query: CompanionAutonomyProposalInboxQuery = {}): CompanionAutonomyProposalInboxPage {
    const page = this.store.listProposals(query);
    return {
      total: page.total,
      limit: page.limit,
      offset: page.offset,
      items: page.items.map(toCompanionAutonomyProposalView),
    };
  }

  view(proposalId: string): CompanionAutonomyProposalView | null {
    const p = this.store.getProposal(proposalId);
    return p ? toCompanionAutonomyProposalView(p) : null;
  }

  private decide(
    proposalId: string,
    decision: CompanionAutonomyDecisionKind,
    input: unknown,
    at?: string,
  ): DomainResult<CompanionAutonomyProposalView> {
    if (!validDecisionInput(input)) {
      return errResult("PROPOSAL_INVALID", "需要当前 expectedRevision 和 confirm:true。");
    }
    const result = this.store.decideProposal(proposalId, decision, input.expectedRevision, at);
    if (!result.ok) return result;
    return okResult(toCompanionAutonomyProposalView(result.data));
  }

  accept(proposalId: string, input: unknown, at?: string): DomainResult<CompanionAutonomyProposalView> {
    return this.decide(proposalId, "accept", input, at);
  }

  reject(proposalId: string, input: unknown, at?: string): DomainResult<CompanionAutonomyProposalView> {
    return this.decide(proposalId, "reject", input, at);
  }

  defer(proposalId: string, input: unknown, at?: string): DomainResult<CompanionAutonomyProposalView> {
    return this.decide(proposalId, "defer", input, at);
  }

  reopen(proposalId: string, expectedRevision: number, at?: string): DomainResult<CompanionAutonomyProposalView> {
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
      return errResult("PROPOSAL_INVALID", "需要当前 expectedRevision。");
    }
    const result = this.store.reopenDeferredProposal(proposalId, expectedRevision, at);
    if (!result.ok) return result;
    return okResult(toCompanionAutonomyProposalView(result.data));
  }
}

export { COMPANION_AUTONOMY_LIMITS };
