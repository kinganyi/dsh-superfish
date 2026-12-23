/**
 * Companion autonomy PulseScheduler — P5-A-0 shadow-proposal MVP.
 *
 * Pure DI, single-flight, deterministic: `tick(now?)` reads the live global switch first and
 * returns a fixed enum `skipped` string. It never throws. With the global switch false it does
 * zero reads/writes and never constructs or calls the planner.
 *
 * Gates ran in order: disabled → no contract → no new `sf_events` after the persisted cursor →
 * quiet window → plan budget/cadence → one candidate (dedupe by candidate_key) → injected
 * `planner.plan(input)` → strict p5a.plan.v1 validation → a pending_owner/auto_authorized
 * proposal (or candidate discard). There is no execution path: it never calls a network, model
 * provider, gateway, grant store or session runtime. The planner is an injected test fake in
 * this slice; the host default is the deterministic no-op planner (always no_action).
 */
import {
  COMPANION_AUTONOMY_LIMITS,
  COMPANION_AUTONOMY_DEFAULT_ALLOWED_EVENTS,
  buildCompanionAutonomyCandidateKey,
  buildCompanionAutonomyProposalTitle,
  companionAutonomyDayKey,
  companionAutonomyHourKey,
  isCompanionAutonomyQuietTime,
  type CompanionAutonomyCandidate,
  type CompanionAutonomyContract,
  type CompanionAutonomyOriginalEvidenceLookup,
  type CompanionAutonomyProposalState,
  type CompanionAutonomyTickSkip,
} from "../domain/companion-autonomy.ts";
import { canonicalJson } from "../domain/events-hashchain.ts";
import { sha256Hex } from "../domain/hashing.ts";
import type { CompanionAutonomyStore } from "../storage/companion-autonomy-store.ts";
import {
  decideCompanionAutonomyProposalState,
  validateCompanionAutonomyPlanOutput,
  type CompanionAutonomyPlanInput,
  type CompanionAutonomyPlannerPort,
} from "./companion-autonomy-planner.ts";

export const COMPANION_AUTONOMY_POLL_INTERVAL_MS = 60_000 as const;

export interface CompanionAutonomyTickResult {
  /** The only outcomes; `candidate_created` includes candidateId. No text is returned. */
  readonly skipped: CompanionAutonomyTickSkip;
  readonly candidateId?: string;
  readonly proposalId?: string;
  readonly proposalState?: CompanionAutonomyProposalState | "discarded";
  readonly reasonCode?: string;
}

export interface CompanionAutonomyPulseSchedulerOptions {
  /** Live global switch read at the top of every tick (never cached in the scheduler). */
  readonly isEnabled: () => boolean;
  readonly store: CompanionAutonomyStore;
  /** Injected planner. Tests pass a deterministic fake; host default is no-op no_action. */
  readonly planner?: CompanionAutonomyPlannerPort;
  /** Host-side owner-authored evidence lookup for classifyOriginal. Absent => never original. */
  readonly ownerEvidence?: CompanionAutonomyOriginalEvidenceLookup | null;
  /** Epoch-ms clock; `tick(now)` overrides it. */
  readonly now?: () => number;
}

export class CompanionAutonomyPulseScheduler {
  private readonly isEnabled: () => boolean;
  private readonly store: CompanionAutonomyStore;
  private readonly planner: CompanionAutonomyPlannerPort | null;
  private readonly ownerEvidence: CompanionAutonomyOriginalEvidenceLookup | null;
  private readonly now: () => number;
  private running = false;

  constructor(options: CompanionAutonomyPulseSchedulerOptions) {
    if (!options || typeof options.isEnabled !== "function") throw new TypeError("PulseScheduler requires isEnabled");
    if (!options.store) throw new TypeError("PulseScheduler requires store");
    this.isEnabled = options.isEnabled;
    this.store = options.store;
    this.planner = options.planner ?? null;
    this.ownerEvidence = options.ownerEvidence ?? null;
    this.now = options.now ?? (() => Date.now());
  }

  async tick(nowOverride?: number): Promise<CompanionAutonomyTickResult> {
    // The default-off gate is first: with the switch false nothing else is touched.
    if (this.isEnabled() !== true) return { skipped: "disabled" };
    if (this.running) return { skipped: "busy" };
    this.running = true;
    try {
      return await this.runTick(nowOverride);
    } catch {
      return { skipped: "stopped" };
    } finally {
      this.running = false;
    }
  }

  private async runTick(nowOverride?: number): Promise<CompanionAutonomyTickResult> {
    const nowMs = nowOverride ?? this.now();
    if (typeof nowMs !== "number" || !Number.isFinite(nowMs)) return { skipped: "stopped" };
    const at = new Date(nowMs).toISOString();

    let contracts: CompanionAutonomyContract[];
    try {
      contracts = this.store.listContracts();
    } catch {
      return { skipped: "stopped" };
    }
    if (contracts.length === 0) return { skipped: "no_contract" };

    let contract: CompanionAutonomyContract | null = null;
    for (const c of contracts) {
      if (c.state !== "active") continue;
      if (nowMs >= Date.parse(c.expiresAt)) {
        try { this.store.expireContract(c.contractId, c.contractVersion, at); } catch { /* treat as stopped */ }
        return { skipped: "stopped" };
      }
      contract = c;
      break;
    }
    if (contract === null) return { skipped: "stopped" };

    const state = this.store.getState(contract.contractId);
    if (!state) return { skipped: "stopped" };
    if (state.stopEpoch > 0) return { skipped: "stopped" };

    // Only a real new sf_events row after the persisted cursor counts; no heartbeat, no signal
    // injection. Out-of-scope event types never create a candidate.
    let events: Array<{ seq: number; type: string }>;
    try {
      events = this.store.listEventsAfter(state.lastEventSeq, 500);
    } catch {
      return { skipped: "stopped" };
    }
    if (events.length === 0) return { skipped: "no_new_fact" };
    const allowed = contract.allowedEvents.length > 0
      ? contract.allowedEvents
      : COMPANION_AUTONOMY_DEFAULT_ALLOWED_EVENTS;
    const matched = events.filter((e) => allowed.includes(e.type));
    if (matched.length === 0) return { skipped: "no_new_fact" };

    if (isCompanionAutonomyQuietTime(contract.quiet, nowMs)) return { skipped: "quiet" };

    const timezone = contract.quiet.timezone;
    const dayKey = companionAutonomyDayKey(nowMs, timezone);
    const hourKey = companionAutonomyHourKey(nowMs, timezone);
    const maxPerDay = Number(contract.budget.maxPlansPerDay);
    const maxPerHour = Number(contract.budget.maxPlansPerHour ?? COMPANION_AUTONOMY_LIMITS.maxPlansPerHour);
    if (this.store.countOpenProposals(contract.contractId) >= COMPANION_AUTONOMY_LIMITS.maxOpenProposalsPerContract) {
      return { skipped: "budget_empty" };
    }
    if (!this.store.reservePlanBudget(contract.contractId, dayKey, hourKey, maxPerDay, maxPerHour, at)) {
      return { skipped: "budget_empty" };
    }

    const fromSeq = matched[0]!.seq;
    const toSeq = matched[matched.length - 1]!.seq;
    const sourceRefs = matched.slice(0, 32).map((e) => ({ kind: "event", id: String(e.seq), revision: 1 }));
    const candidateKey = buildCompanionAutonomyCandidateKey({
      contractId: contract.contractId,
      contractVersion: contract.contractVersion,
      sourceSeqFrom: fromSeq,
      sourceSeqTo: toSeq,
      sourceRefs,
    });
    const cursorTo = Math.max(...events.map((e) => e.seq));
    let created: { created: boolean; candidate: CompanionAutonomyCandidate };
    try {
      created = this.store.createCandidateFromEvents({
        contractId: contract.contractId,
        contractVersion: contract.contractVersion,
        candidateKey,
        sourceSeqFrom: fromSeq,
        sourceSeqTo: toSeq,
        cursorTo,
        sourceRefs,
        at,
        expiresAt: new Date(nowMs + COMPANION_AUTONOMY_LIMITS.candidateTtlMs).toISOString(),
      });
    } catch {
      return { skipped: "stopped" };
    }
    if (!created.created) {
      // Duplicate/replay of the same candidate_key is idempotent: original candidate is kept,
      // no second audit row and no planner call in this tick.
      return { skipped: "candidate_created", candidateId: created.candidate.candidateId };
    }
    const candidate = created.candidate;

    if (!this.store.markCandidatePlanning(candidate.candidateId)) {
      return { skipped: "candidate_created", candidateId: candidate.candidateId };
    }

    if (this.planner === null) {
      this.store.markCandidateDiscarded(candidate.candidateId, "NO_PLANNER", at);
      return { skipped: "candidate_created", candidateId: candidate.candidateId, proposalState: "discarded", reasonCode: "NO_PLANNER" };
    }

    const planInput: CompanionAutonomyPlanInput = {
      candidateId: candidate.candidateId,
      contractId: contract.contractId,
      contractVersion: contract.contractVersion,
      sourceSeqFrom: candidate.sourceSeqFrom,
      sourceSeqTo: candidate.sourceSeqTo,
      sourceRefs: candidate.sourceRefs,
      allowedActions: contract.allowedActions,
      allowedTargets: contract.allowedTargets,
      allowedCapabilityIds: contract.allowedCapabilityIds,
      allowInScopeExtra: contract.allowInScopeExtra,
      allowOriginalContinue: contract.allowOriginalContinue,
      now: at,
    };

    let raw: unknown;
    try {
      raw = await this.planner.plan(planInput);
    } catch {
      const outcome = this.store.recordPlanInvalid(candidate.candidateId, at);
      return {
        skipped: "candidate_created", candidateId: candidate.candidateId, proposalState: "discarded",
        reasonCode: outcome.paused ? "PLAN_INVALID_PAUSED" : "PLAN_INVALID",
      };
    }

    const validated = validateCompanionAutonomyPlanOutput(raw, {
      candidateId: candidate.candidateId,
      contractId: contract.contractId,
      contractVersion: contract.contractVersion,
    });
    if (!validated.ok) {
      const outcome = this.store.recordPlanInvalid(candidate.candidateId, at);
      return {
        skipped: "candidate_created", candidateId: candidate.candidateId, proposalState: "discarded",
        reasonCode: outcome.paused ? "PLAN_INVALID_PAUSED" : "PLAN_INVALID",
      };
    }
    const plan = validated.plan;
    if (plan.classification === "no_action") {
      this.store.markCandidateDiscarded(candidate.candidateId, "PLAN_NO_ACTION", at);
      return { skipped: "candidate_created", candidateId: candidate.candidateId, proposalState: "discarded", reasonCode: "PLAN_NO_ACTION" };
    }

    const disposition = decideCompanionAutonomyProposalState(plan, contract, this.ownerEvidence);
    const planDigest = sha256Hex(canonicalJson(plan));
    const createdProposal = this.store.createProposalFromPlan({
      contractId: contract.contractId,
      candidateId: candidate.candidateId,
      contractVersion: contract.contractVersion,
      classification: plan.classification,
      state: disposition,
      title: buildCompanionAutonomyProposalTitle(plan.classification, plan.summary),
      summary: plan.summary,
      evidenceRefs: plan.evidenceRefs,
      requestedAction: plan.nextAction,
      estimatedCost: plan.estimatedCost,
      planDigest,
      at,
      expiresAt: new Date(nowMs + COMPANION_AUTONOMY_LIMITS.proposalTtlMs).toISOString(),
    });
    if (!createdProposal.ok) {
      return { skipped: "candidate_created", candidateId: candidate.candidateId, reasonCode: "PROPOSAL_CREATE_FAILED" };
    }
    return {
      skipped: "candidate_created",
      candidateId: candidate.candidateId,
      proposalId: createdProposal.data.proposalId,
      proposalState: disposition,
    };
  }
}
