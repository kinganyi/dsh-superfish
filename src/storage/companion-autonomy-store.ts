/**
 * Companion autonomy shadow-proposal store (control database, migration 0045 / v60).
 *
 * P5-A-0 only: contract + state + candidate + proposal + append-only audit. There is no run
 * table, no budget ledger, no grant store touch and no execution method in this module.
 *
 * Every write is a synchronous `inImmediateTx` transaction that follows the DB state-machine
 * triggers: a candidate starts `new`; only a host claim can move new -> planning -> proposed;
 * owner decisions only move pending_owner -> accepted | rejected | deferred. Illegal edges are
 * rejected by SQLite triggers, not just by this class. Every transition appends exactly one
 * hash-chained audit row in the same transaction.
 */
import {
  COMPANION_AUTONOMY_DEFAULT_ALLOWED_EVENTS,
  COMPANION_AUTONOMY_LIMITS,
  COMPANION_AUTONOMY_ACTION_KINDS,
  COMPANION_AUTONOMY_AUDIT_EVENT_TYPES,
  COMPANION_AUTONOMY_CLASSIFICATIONS,
  COMPANION_AUTONOMY_CONTRACT_STATES,
  COMPANION_AUTONOMY_AUDIT_GENESIS_HASH,
  CompanionAutonomyError,
  buildCompanionAutonomyCandidateKey,
  companionAutonomyAuditHash,
  companionAutonomyId,
  isValidCompanionAutonomyQuietTime,
  isValidCompanionAutonomyTimezone,
  type CompanionAutonomyAuditActor,
  type CompanionAutonomyAuditEventType,
  type CompanionAutonomyAuditRow,
  type CompanionAutonomyBudget,
  type CompanionAutonomyCandidate,
  type CompanionAutonomyCandidateState,
  type CompanionAutonomyClassification,
  type CompanionAutonomyContract,
  type CompanionAutonomyContractState,
  type CompanionAutonomyDecisionKind,
  type CompanionAutonomyProposal,
  type CompanionAutonomyProposalState,
  type CompanionAutonomyQuietWindow,
  type CompanionAutonomySourceRef,
  type CompanionAutonomyState,
  type CompanionAutonomyEstimatedCost,
  type CompanionAutonomyRequestedAction,
} from "../domain/companion-autonomy.ts";
import { errResult, okResult, type DomainResult } from "../domain/types.ts";
import { nowIso } from "../domain/ids.ts";
import { ensureMigrations } from "./migrator.ts";
import { inImmediateTx, type SqlDatabase } from "./sqlite-engine.ts";

type Row = Record<string, unknown>;

export interface CompanionAutonomyStoreOptions {
  /** ISO UTC timestamp source for store-direct writes; callers may pass an explicit `at`. */
  readonly now?: () => string;
}

export interface CompanionAutonomyContractDraft {
  readonly ownerId: string;
  readonly projectId: string;
  readonly streamId?: string | null;
  readonly allowedActions?: readonly string[];
  readonly allowedCapabilityIds?: readonly string[];
  readonly allowedTargets?: readonly string[];
  readonly allowedEvents?: readonly string[];
  readonly allowInScopeExtra?: boolean;
  readonly allowOriginalContinue?: boolean;
  readonly budget: CompanionAutonomyBudget | Record<string, unknown>;
  readonly quiet: CompanionAutonomyQuietWindow;
  readonly expiresAt: string;
}

export interface CompanionAutonomyCandidateInput {
  readonly contractId: string;
  readonly contractVersion: number;
  readonly candidateKey: string;
  readonly sourceSeqFrom: number;
  readonly sourceSeqTo: number;
  /** The cursor value to write to sf_autonomy_state.last_event_seq in the same transaction. */
  readonly cursorTo: number;
  readonly sourceRefs: readonly CompanionAutonomySourceRef[];
  readonly at: string;
  readonly expiresAt: string;
}

export interface CompanionAutonomyProposalInput {
  readonly contractId: string;
  readonly candidateId: string;
  readonly contractVersion: number;
  readonly classification: CompanionAutonomyClassification;
  readonly state: "pending_owner" | "auto_authorized";
  readonly title: string;
  readonly summary: string;
  readonly evidenceRefs: readonly CompanionAutonomySourceRef[];
  readonly requestedAction: CompanionAutonomyRequestedAction | null;
  readonly estimatedCost: CompanionAutonomyEstimatedCost | null;
  readonly planDigest: string;
  readonly at: string;
  readonly expiresAt: string;
}

export interface CompanionAutonomyProposalListQuery {
  readonly limit?: number;
  readonly offset?: number;
  readonly state?: CompanionAutonomyProposalState;
}

export interface CompanionAutonomyProposalListPage {
  readonly total: number;
  readonly limit: number;
  readonly offset: number;
  readonly items: readonly CompanionAutonomyProposal[];
}

const MAX_TEXT = 1024;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isBoundedText(value: unknown, min: number, max: number): value is string {
  return typeof value === "string" && value.length >= min && value.length <= max
    && value.trim() === value && !/[\u0000-\u001F\u007F]/.test(value);
}

function isIsoUtc(value: unknown): value is string {
  if (typeof value !== "string" || value.length !== 24) return false;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value;
}

function parseStringArray(value: unknown, max: number): string[] | null {
  if (!Array.isArray(value) || value.length > max) return null;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item.length < 1 || item.length > 128 || item.trim() !== item) return null;
    if (seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

function mapContract(row: Row): CompanionAutonomyContract {
  const jsonArray = (raw: unknown): string[] => {
    try {
      const value = JSON.parse(String(raw));
      return Array.isArray(value) ? value.map(String) : [];
    } catch {
      return [];
    }
  };
  return {
    contractId: String(row.contract_id),
    ownerId: String(row.owner_id),
    projectId: String(row.project_id),
    streamId: row.stream_id === null ? null : String(row.stream_id),
    state: String(row.state) as CompanionAutonomyContractState,
    contractVersion: Number(row.contract_version),
    allowedActions: jsonArray(row.allowed_actions_json),
    allowedCapabilityIds: jsonArray(row.allowed_capability_ids_json),
    allowedTargets: jsonArray(row.allowed_targets_json),
    allowedEvents: jsonArray(row.allowed_events_json),
    allowInScopeExtra: Number(row.allow_in_scope_extra) === 1,
    allowOriginalContinue: Number(row.allow_original_continue) === 1,
    budget: (() => { try { return JSON.parse(String(row.budget_json)) as CompanionAutonomyBudget; } catch { return { maxPlansPerDay: 0 }; } })(),
    quiet: (() => { try { return JSON.parse(String(row.quiet_json)) as CompanionAutonomyQuietWindow; } catch { return { start: "00:00", end: "00:00", timezone: "Asia/Shanghai" }; } })(),
    expiresAt: String(row.expires_at),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    stoppedAt: row.stopped_at === null ? null : String(row.stopped_at),
    stopReason: row.stop_reason === null ? null : String(row.stop_reason),
  };
}

function mapState(row: Row): CompanionAutonomyState {
  return {
    contractId: String(row.contract_id),
    lastEventSeq: Number(row.last_event_seq),
    consecutiveFailures: Number(row.consecutive_failures),
    stopEpoch: Number(row.stop_epoch),
    plansDayKey: row.plans_day_key === null ? null : String(row.plans_day_key),
    plansUsed: Number(row.plans_used),
    plansHourKey: row.plans_hour_key === null ? null : String(row.plans_hour_key),
    plansHourUsed: Number(row.plans_hour_used),
    updatedAt: String(row.updated_at),
  };
}

function mapCandidate(row: Row): CompanionAutonomyCandidate {
  let refs: CompanionAutonomySourceRef[] = [];
  try {
    const parsed = JSON.parse(String(row.source_refs_json)) as unknown;
    if (Array.isArray(parsed)) refs = parsed as CompanionAutonomySourceRef[];
  } catch { /* validated on insert */ }
  return {
    candidateId: String(row.candidate_id),
    contractId: String(row.contract_id),
    contractVersion: Number(row.contract_version),
    candidateKey: String(row.candidate_key),
    sourceSeqFrom: Number(row.source_seq_from),
    sourceSeqTo: Number(row.source_seq_to),
    sourceRefs: refs,
    state: String(row.state) as CompanionAutonomyCandidateState,
    createdAt: String(row.created_at),
    expiresAt: String(row.expires_at),
    proposalId: row.proposal_id === null ? null : String(row.proposal_id),
  };
}

function mapProposal(row: Row): CompanionAutonomyProposal {
  const parseJson = (raw: unknown): unknown => {
    if (raw === null || raw === undefined) return null;
    try { return JSON.parse(String(raw)); } catch { return null; }
  };
  const refs = parseJson(row.evidence_refs_json);
  return {
    proposalId: String(row.proposal_id),
    contractId: String(row.contract_id),
    candidateId: String(row.candidate_id),
    contractVersion: Number(row.contract_version),
    classification: String(row.classification) as CompanionAutonomyClassification,
    state: String(row.state) as CompanionAutonomyProposalState,
    title: String(row.title),
    summary: String(row.summary),
    evidenceRefs: Array.isArray(refs) ? (refs as CompanionAutonomySourceRef[]) : [],
    requestedAction: parseJson(row.requested_action_json) as CompanionAutonomyRequestedAction | null,
    estimatedCost: parseJson(row.estimated_cost_json) as CompanionAutonomyEstimatedCost | null,
    planDigest: String(row.plan_digest),
    expiresAt: String(row.expires_at),
    revision: Number(row.revision),
    createdAt: String(row.created_at),
    decidedAt: row.decided_at === null ? null : String(row.decided_at),
    decisionKind: row.decision_kind === null ? null : String(row.decision_kind) as CompanionAutonomyDecisionKind,
    decidedBy: row.decided_by === null ? null : String(row.decided_by),
  };
}

function mapAudit(row: Row): CompanionAutonomyAuditRow {
  return {
    seq: Number(row.seq),
    auditId: String(row.audit_id),
    at: String(row.at),
    actor: String(row.actor) as CompanionAutonomyAuditActor,
    eventType: String(row.event_type) as CompanionAutonomyAuditEventType,
    contractId: String(row.contract_id),
    candidateId: row.candidate_id === null ? null : String(row.candidate_id),
    proposalId: row.proposal_id === null ? null : String(row.proposal_id),
    contractVersion: Number(row.contract_version),
    reasonCode: String(row.reason_code),
    planDigest: row.plan_digest === null ? null : String(row.plan_digest),
    evidenceRef: row.evidence_ref === null ? null : String(row.evidence_ref),
    grantRef: row.grant_ref === null ? null : String(row.grant_ref),
    invocationAuditId: row.invocation_audit_id === null ? null : String(row.invocation_audit_id),
    prevHash: String(row.prev_hash),
    hash: String(row.hash),
  };
}

const BUDGET_KEYS = new Set([
  "maxPlansPerDay", "maxPlansPerHour", "maxDispatchesPerDay", "maxToolCallsPerDay",
  "maxTokensPerDay", "maxWallClockMsPerDay", "maxTotalDispatches",
]);

function validateContractDraft(draft: unknown): CompanionAutonomyContractDraft {
  if (!isPlainRecord(draft)) throw new CompanionAutonomyError("AUTONOMY_INVALID");
  const allowedKeys = new Set([
    "ownerId", "projectId", "streamId", "allowedActions", "allowedCapabilityIds", "allowedTargets",
    "allowedEvents", "allowInScopeExtra", "allowOriginalContinue", "budget", "quiet", "expiresAt",
  ]);
  for (const key of Object.keys(draft)) if (!allowedKeys.has(key)) throw new CompanionAutonomyError("AUTONOMY_INVALID");
  if (!isBoundedText(draft.ownerId, 1, 128) || !isBoundedText(draft.projectId, 1, 128)) {
    throw new CompanionAutonomyError("AUTONOMY_INVALID");
  }
  if (draft.streamId !== undefined && draft.streamId !== null && !isBoundedText(draft.streamId, 1, 128)) {
    throw new CompanionAutonomyError("AUTONOMY_INVALID");
  }
  const allowedActions = draft.allowedActions === undefined ? [] : parseStringArray(draft.allowedActions, 16);
  if (allowedActions === null || allowedActions.some((a) => !(COMPANION_AUTONOMY_ACTION_KINDS as readonly string[]).includes(a))) {
    throw new CompanionAutonomyError("AUTONOMY_INVALID");
  }
  const allowedCapabilityIds = draft.allowedCapabilityIds === undefined ? [] : parseStringArray(draft.allowedCapabilityIds, 32);
  const allowedTargets = draft.allowedTargets === undefined ? [] : parseStringArray(draft.allowedTargets, 64);
  if (allowedCapabilityIds === null || allowedTargets === null) throw new CompanionAutonomyError("AUTONOMY_INVALID");
  const allowedEvents = draft.allowedEvents === undefined ? [] : parseStringArray(draft.allowedEvents, 64);
  if (allowedEvents === null) throw new CompanionAutonomyError("AUTONOMY_INVALID");
  for (const evt of allowedEvents) {
    if (!(COMPANION_AUTONOMY_DEFAULT_ALLOWED_EVENTS as readonly string[]).includes(evt)) {
      throw new CompanionAutonomyError("AUTONOMY_INVALID");
    }
  }
  if (!isPlainRecord(draft.budget)) throw new CompanionAutonomyError("AUTONOMY_INVALID");
  const budget: Record<string, unknown> = { ...draft.budget };
  for (const key of Object.keys(budget)) if (!BUDGET_KEYS.has(key)) throw new CompanionAutonomyError("AUTONOMY_INVALID");
  const maxPlansPerDay = budget.maxPlansPerDay;
  if (typeof maxPlansPerDay !== "number" || !Number.isSafeInteger(maxPlansPerDay) || maxPlansPerDay < 1) {
    throw new CompanionAutonomyError("AUTONOMY_INVALID");
  }
  for (const [k, v] of Object.entries(budget)) {
    if (v === undefined) continue;
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) throw new CompanionAutonomyError("AUTONOMY_INVALID");
  }
  const maxPlansPerHour = budget.maxPlansPerHour === undefined ? COMPANION_AUTONOMY_LIMITS.maxPlansPerHour : budget.maxPlansPerHour;
  if (typeof maxPlansPerHour !== "number" || maxPlansPerHour < 1 || maxPlansPerHour > COMPANION_AUTONOMY_LIMITS.maxPlansPerHour) {
    throw new CompanionAutonomyError("AUTONOMY_INVALID");
  }
  const quiet = draft.quiet;
  if (!isPlainRecord(quiet)) throw new CompanionAutonomyError("AUTONOMY_INVALID");
  if (Object.keys(quiet).some((k) => k !== "start" && k !== "end" && k !== "timezone")) {
    throw new CompanionAutonomyError("AUTONOMY_INVALID");
  }
  if (!isValidCompanionAutonomyQuietTime(quiet.start) || !isValidCompanionAutonomyQuietTime(quiet.end)
    || !isValidCompanionAutonomyTimezone(quiet.timezone)) {
    throw new CompanionAutonomyError("AUTONOMY_INVALID");
  }
  if (!isIsoUtc(draft.expiresAt)) throw new CompanionAutonomyError("AUTONOMY_INVALID");
  if (draft.allowInScopeExtra !== undefined && typeof draft.allowInScopeExtra !== "boolean") throw new CompanionAutonomyError("AUTONOMY_INVALID");
  if (draft.allowOriginalContinue !== undefined && typeof draft.allowOriginalContinue !== "boolean") throw new CompanionAutonomyError("AUTONOMY_INVALID");
  return {
    ownerId: draft.ownerId,
    projectId: draft.projectId,
    streamId: (draft.streamId as string | null | undefined) ?? null,
    allowedActions,
    allowedCapabilityIds,
    allowedTargets,
    allowedEvents,
    allowInScopeExtra: draft.allowInScopeExtra === true,
    allowOriginalContinue: draft.allowOriginalContinue === true,
    budget: { ...budget, maxPlansPerDay, maxPlansPerHour } as CompanionAutonomyBudget,
    quiet: { start: quiet.start, end: quiet.end, timezone: quiet.timezone } as CompanionAutonomyQuietWindow,
    expiresAt: draft.expiresAt as string,
  };
}

export class CompanionAutonomyStore {
  private readonly db: SqlDatabase;
  private readonly now: () => string;

  constructor(db: SqlDatabase, options: CompanionAutonomyStoreOptions = {}) {
    this.db = db;
    this.now = options.now ?? (() => nowIso());
    ensureMigrations(this.db, "control");
  }

  // ── contracts ────────────────────────────────────────────────────────────

  listContracts(): CompanionAutonomyContract[] {
    const rows = this.db.prepare("SELECT * FROM sf_autonomy_contracts ORDER BY created_at ASC, contract_id ASC").all() as Row[];
    return rows.map(mapContract);
  }

  getContract(contractId: string): CompanionAutonomyContract | null {
    const row = this.db.prepare("SELECT * FROM sf_autonomy_contracts WHERE contract_id=?").get(contractId) as Row | undefined;
    return row ? mapContract(row) : null;
  }

  createContract(draft: unknown, at?: string): DomainResult<CompanionAutonomyContract> {
    try {
      const valid = validateContractDraft(draft);
      const atIso = at ?? this.now();
      if (atIso >= valid.expiresAt) return errResult("AUTONOMY_INVALID", "合同期限无效。");
      const contractId = companionAutonomyId("auc", Date.parse(atIso));
      const budgetJson = JSON.stringify(valid.budget);
      const quietJson = JSON.stringify(valid.quiet);
      const contract = inImmediateTx(this.db, () => {
        this.db.prepare(`
          INSERT INTO sf_autonomy_contracts(
            contract_id, owner_id, project_id, stream_id, state, contract_version,
            allowed_actions_json, allowed_capability_ids_json, allowed_targets_json, allowed_events_json,
            allow_in_scope_extra, allow_original_continue, budget_json, quiet_json,
            expires_at, created_at, updated_at, stopped_at, stop_reason
          ) VALUES (?, ?, ?, ?, 'active', 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)
        `).run(
          contractId, valid.ownerId, valid.projectId, valid.streamId,
          JSON.stringify(valid.allowedActions), JSON.stringify(valid.allowedCapabilityIds),
          JSON.stringify(valid.allowedTargets), JSON.stringify(valid.allowedEvents),
          valid.allowInScopeExtra ? 1 : 0, valid.allowOriginalContinue ? 1 : 0,
          budgetJson, quietJson, valid.expiresAt, atIso, atIso,
        );
        this.db.prepare(`
          INSERT INTO sf_autonomy_state(contract_id, last_event_seq, consecutive_failures, stop_epoch,
            plans_day_key, plans_used, plans_hour_key, plans_hour_used, updated_at)
          VALUES (?, 0, 0, 0, NULL, 0, NULL, 0, ?)
        `).run(contractId, atIso);
        this.appendAudit({
          at: atIso, actor: "owner", eventType: "contract.created", contractId,
          contractVersion: 1, reasonCode: "OWNER_CREATED",
        });
        return this.getContract(contractId)!;
      });
      return okResult(contract);
    } catch (error) {
      const code = error instanceof CompanionAutonomyError ? error.code : "AUTONOMY_INVALID";
      return errResult(code, "自主推进合同无效。");
    }
  }

  private transitionContract(
    contractId: string,
    expectedVersion: number,
    target: "paused" | "revoked" | "expired",
    reason: string,
    at: string,
    actor: CompanionAutonomyAuditActor = "owner",
  ): DomainResult<CompanionAutonomyContract> {
    try {
      const result = inImmediateTx(this.db, () => {
        const current = this.getContract(contractId);
        if (!current) throw new CompanionAutonomyError("AUTONOMY_NOT_FOUND");
        if (current.state !== "active" || current.contractVersion !== expectedVersion) {
          throw new CompanionAutonomyError("AUTONOMY_CONFLICT");
        }
        const updated = this.db.prepare(`
          UPDATE sf_autonomy_contracts
             SET state=?, contract_version=contract_version+1, stopped_at=?, stop_reason=?, updated_at=?
           WHERE contract_id=? AND contract_version=? AND state='active'
        `).run(target, at, reason, at, contractId, expectedVersion);
        if (Number(updated.changes) !== 1) throw new CompanionAutonomyError("AUTONOMY_CONFLICT");
        this.db.prepare(`
          UPDATE sf_autonomy_state SET stop_epoch=stop_epoch+1, updated_at=? WHERE contract_id=?
        `).run(at, contractId);
        // Stop semantics: pending candidates/proposals are withdrawn in the same transaction.
        const cands = this.db.prepare(
          "SELECT candidate_id, state, contract_version FROM sf_autonomy_candidates WHERE contract_id=? AND state IN ('new','planning')",
        ).all(contractId) as Row[];
        for (const c of cands) {
          this.db.prepare("UPDATE sf_autonomy_candidates SET state='expired' WHERE candidate_id=? AND state=?").run(String(c.candidate_id), String(c.state));
          this.appendAudit({
            at, actor, eventType: "candidate.discarded", contractId,
            candidateId: String(c.candidate_id), contractVersion: Number(c.contract_version), reasonCode: "CONTRACT_STOPPED",
          });
        }
        const props = this.db.prepare(
          "SELECT proposal_id, state, contract_version FROM sf_autonomy_proposals WHERE contract_id=? AND state IN ('pending_owner','auto_authorized','deferred')",
        ).all(contractId) as Row[];
        for (const p of props) {
          const state = String(p.state);
          if (state === "deferred") {
            this.db.prepare(
              "UPDATE sf_autonomy_proposals SET state='withdrawn', revision=revision+1, decided_at=NULL, decision_kind=NULL, decided_by=NULL WHERE proposal_id=? AND state='deferred'",
            ).run(String(p.proposal_id));
          } else {
            this.db.prepare("UPDATE sf_autonomy_proposals SET state='withdrawn', revision=revision+1 WHERE proposal_id=? AND state=?").run(String(p.proposal_id), state);
          }
          this.appendAudit({
            at, actor, eventType: "proposal.withdrawn", contractId,
            proposalId: String(p.proposal_id), contractVersion: Number(p.contract_version), reasonCode: "CONTRACT_STOPPED",
          });
        }
        this.appendAudit({
          at, actor, eventType: target === "paused" ? "contract.paused" : target === "revoked" ? "contract.revoked" : "contract.expired",
          contractId, contractVersion: expectedVersion + 1, reasonCode: reason,
        });
        return this.getContract(contractId)!;
      });
      return okResult(result);
    } catch (error) {
      const code = error instanceof CompanionAutonomyError ? error.code : "AUTONOMY_CONFLICT";
      return errResult(code, "自主推进合同状态更新失败。");
    }
  }

  pauseContract(contractId: string, expectedVersion: number, reason: string, at?: string): DomainResult<CompanionAutonomyContract> {
    return this.transitionContract(contractId, expectedVersion, "paused", reason, at ?? this.now(), "owner");
  }

  expireContract(contractId: string, expectedVersion: number, at?: string): DomainResult<CompanionAutonomyContract> {
    return this.transitionContract(contractId, expectedVersion, "expired", "CONTRACT_EXPIRED", at ?? this.now(), "host:autonomy");
  }

  // ── state + event cursor ────────────────────────────────────────────────

  getState(contractId: string): CompanionAutonomyState | null {
    const row = this.db.prepare("SELECT * FROM sf_autonomy_state WHERE contract_id=?").get(contractId) as Row | undefined;
    return row ? mapState(row) : null;
  }

  listEventsAfter(seq: number, limit = 500): Array<{ readonly seq: number; readonly type: string }> {
    const rows = this.db.prepare("SELECT seq, type FROM sf_events WHERE seq > ? ORDER BY seq ASC LIMIT ?").all(seq, limit) as Row[];
    return rows.map((r) => ({ seq: Number(r.seq), type: String(r.type) }));
  }

  /** Reserve one plan-budget unit for this contract/day/hour. Atomic guarded UPDATE (changes=1). */
  reservePlanBudget(contractId: string, dayKey: string, hourKey: string, maxPerDay: number, maxPerHour: number, at: string): boolean {
    return inImmediateTx(this.db, () => {
      const s = this.getState(contractId);
      if (!s) return false;
      const dayReset = s.plansDayKey !== dayKey;
      const hourReset = s.plansHourKey !== hourKey;
      const usedDay = dayReset ? 0 : s.plansUsed;
      const usedHour = hourReset ? 0 : s.plansHourUsed;
      if (usedDay >= maxPerDay || usedHour >= maxPerHour) return false;
      const res = this.db.prepare(`
        UPDATE sf_autonomy_state
           SET plans_day_key=?, plans_used=?, plans_hour_key=?, plans_hour_used=?, updated_at=?
         WHERE contract_id=?
      `).run(dayKey, usedDay + 1, hourKey, usedHour + 1, at, contractId);
      return Number(res.changes) === 1;
    });
  }

  countOpenProposals(contractId: string): number {
    const row = this.db.prepare(
      "SELECT COUNT(*) AS n FROM sf_autonomy_proposals WHERE contract_id=? AND state IN ('pending_owner','auto_authorized','deferred')",
    ).get(contractId) as Row | undefined;
    return Number(row?.n ?? 0);
  }

  // ── candidates ──────────────────────────────────────────────────────────

  getCandidate(candidateId: string): CompanionAutonomyCandidate | null {
    const row = this.db.prepare("SELECT * FROM sf_autonomy_candidates WHERE candidate_id=?").get(candidateId) as Row | undefined;
    return row ? mapCandidate(row) : null;
  }

  listCandidates(contractId?: string): CompanionAutonomyCandidate[] {
    const rows = contractId
      ? this.db.prepare("SELECT * FROM sf_autonomy_candidates WHERE contract_id=? ORDER BY seq_rowid ASC".replace("seq_rowid", "rowid")).all(contractId) as Row[]
      : this.db.prepare("SELECT * FROM sf_autonomy_candidates ORDER BY rowid ASC").all() as Row[];
    return rows.map(mapCandidate);
  }

  /**
   * Create the single candidate for this event batch and advance sf_autonomy_state.last_event_seq
   * in one immediate transaction. Same candidate_key -> idempotent original candidate (no
   * second audit row). The caller already checked one-per-tick limit.
   */
  createCandidateFromEvents(input: CompanionAutonomyCandidateInput): { readonly created: boolean; readonly candidate: CompanionAutonomyCandidate } {
    return inImmediateTx(this.db, () => {
      const existing = this.db.prepare("SELECT * FROM sf_autonomy_candidates WHERE candidate_key=?").get(input.candidateKey) as Row | undefined;
      if (existing) return { created: false, candidate: mapCandidate(existing) };
      const candidateId = companionAutonomyId("acc", Date.parse(input.at));
      this.db.prepare(`
        INSERT INTO sf_autonomy_candidates(
          candidate_id, contract_id, contract_version, candidate_key, source_seq_from, source_seq_to,
          source_refs_json, state, created_at, expires_at, proposal_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'new', ?, ?, NULL)
      `).run(
        candidateId, input.contractId, input.contractVersion, input.candidateKey,
        input.sourceSeqFrom, input.sourceSeqTo, JSON.stringify(input.sourceRefs), input.at, input.expiresAt,
      );
      const state = this.db.prepare("SELECT last_event_seq FROM sf_autonomy_state WHERE contract_id=?").get(input.contractId) as Row | undefined;
      if (!state) throw new CompanionAutonomyError("AUTONOMY_NO_STATE");
      this.db.prepare("UPDATE sf_autonomy_state SET last_event_seq=?, updated_at=? WHERE contract_id=?").run(input.cursorTo, input.at, input.contractId);
      this.appendAudit({
        at: input.at, actor: "host:autonomy", eventType: "candidate.created", contractId: input.contractId,
        candidateId, contractVersion: input.contractVersion, reasonCode: "NEW_EVENT",
      });
      const row = this.db.prepare("SELECT * FROM sf_autonomy_candidates WHERE candidate_id=?").get(candidateId) as Row;
      return { created: true, candidate: mapCandidate(row) };
    });
  }

  markCandidatePlanning(candidateId: string): boolean {
    const res = this.db.prepare(
      "UPDATE sf_autonomy_candidates SET state='planning' WHERE candidate_id=? AND state='new'",
    ).run(candidateId);
    return Number(res.changes) === 1;
  }

  markCandidateDiscarded(candidateId: string, reasonCode: string, at: string): boolean {
    return inImmediateTx(this.db, () => {
      const c = this.getCandidate(candidateId);
      if (!c || (c.state !== "planning" && c.state !== "new")) return false;
      const res = this.db.prepare(
        "UPDATE sf_autonomy_candidates SET state='discarded' WHERE candidate_id=? AND state=?",
      ).run(candidateId, c.state);
      if (Number(res.changes) !== 1) return false;
      this.appendAudit({
        at, actor: "host:autonomy", eventType: "candidate.discarded", contractId: c.contractId,
        candidateId, contractVersion: c.contractVersion, reasonCode,
      });
      return true;
    });
  }

  /** Record PLAN_INVALID: candidate discarded, failure count+1, auto-pause at the hard limit. */
  recordPlanInvalid(candidateId: string, at: string): { readonly failures: number; readonly paused: boolean } {
    return inImmediateTx(this.db, () => {
      const c = this.getCandidate(candidateId);
      if (!c) throw new CompanionAutonomyError("AUTONOMY_NOT_FOUND");
      const res = this.db.prepare(
        "UPDATE sf_autonomy_candidates SET state='discarded' WHERE candidate_id=? AND state='planning'",
      ).run(candidateId);
      if (Number(res.changes) !== 1) throw new CompanionAutonomyError("AUTONOMY_CONFLICT");
      this.appendAudit({
        at, actor: "host:autonomy", eventType: "plan.rejected", contractId: c.contractId,
        candidateId, contractVersion: c.contractVersion, reasonCode: "PLAN_INVALID",
      });
      this.appendAudit({
        at, actor: "host:autonomy", eventType: "candidate.discarded", contractId: c.contractId,
        candidateId, contractVersion: c.contractVersion, reasonCode: "PLAN_INVALID",
      });
      this.db.prepare(
        "UPDATE sf_autonomy_state SET consecutive_failures=consecutive_failures+1, updated_at=? WHERE contract_id=?",
      ).run(at, c.contractId);
      const s = this.getState(c.contractId)!;
      let paused = false;
      if (s.consecutiveFailures >= COMPANION_AUTONOMY_LIMITS.maxConsecutivePlanInvalid) {
        const pc = this.getContract(c.contractId);
        if (pc && pc.state === "active") {
          this.db.prepare(`
            UPDATE sf_autonomy_contracts SET state='paused', contract_version=contract_version+1,
              stopped_at=?, stop_reason='CONSECUTIVE_FAILURES', updated_at=?
            WHERE contract_id=? AND state='active'
          `).run(at, at, c.contractId);
          this.db.prepare("UPDATE sf_autonomy_state SET stop_epoch=stop_epoch+1, updated_at=? WHERE contract_id=?").run(at, c.contractId);
          this.appendAudit({
            at, actor: "host:autonomy", eventType: "contract.paused", contractId: c.contractId,
            contractVersion: pc.contractVersion + 1, reasonCode: "CONSECUTIVE_FAILURES",
          });
          paused = true;
        }
      }
      return { failures: s.consecutiveFailures, paused };
    });
  }

  resetConsecutiveFailures(contractId: string, at: string): void {
    this.db.prepare("UPDATE sf_autonomy_state SET consecutive_failures=0, updated_at=? WHERE contract_id=?").run(at, contractId);
  }

  // ── proposals ───────────────────────────────────────────────────────────

  getProposal(proposalId: string): CompanionAutonomyProposal | null {
    const row = this.db.prepare("SELECT * FROM sf_autonomy_proposals WHERE proposal_id=?").get(proposalId) as Row | undefined;
    return row ? mapProposal(row) : null;
  }

  listProposals(query: CompanionAutonomyProposalListQuery = {}): CompanionAutonomyProposalListPage {
    const limit = Math.max(1, Math.min(COMPANION_AUTONOMY_LIMITS.listMaxLimit, Math.floor(query.limit ?? COMPANION_AUTONOMY_LIMITS.listDefaultLimit)));
    const offset = Math.max(0, Math.floor(query.offset ?? 0));
    const where = query.state ? "WHERE state=?" : "";
    const params: unknown[] = query.state ? [query.state] : [];
    const total = Number((this.db.prepare(`SELECT COUNT(*) AS n FROM sf_autonomy_proposals ${where}`).get(...params) as Row).n);
    const rows = this.db.prepare(
      `SELECT * FROM sf_autonomy_proposals ${where} ORDER BY created_at DESC, proposal_id DESC LIMIT ? OFFSET ?`,
    ).all(...params, limit, offset) as Row[];
    return { total, limit, offset, items: rows.map(mapProposal) };
  }

  /** Create a proposal from a validated plan: planning candidate -> proposed, one audit row. */
  createProposalFromPlan(input: CompanionAutonomyProposalInput): DomainResult<CompanionAutonomyProposal> {
    try {
      const out = inImmediateTx(this.db, () => {
        const candidate = this.getCandidate(input.candidateId);
        if (!candidate || candidate.state !== "planning") throw new CompanionAutonomyError("AUTONOMY_CONFLICT");
        const proposalId = companionAutonomyId("app", Date.parse(input.at));
        const res = this.db.prepare(
          "UPDATE sf_autonomy_candidates SET state='proposed', proposal_id=? WHERE candidate_id=? AND state='planning'",
        ).run(proposalId, input.candidateId);
        if (Number(res.changes) !== 1) throw new CompanionAutonomyError("AUTONOMY_CONFLICT");
        this.db.prepare(`
          INSERT INTO sf_autonomy_proposals(
            proposal_id, contract_id, candidate_id, contract_version, classification, state,
            title, summary, evidence_refs_json, requested_action_json, estimated_cost_json,
            plan_digest, expires_at, revision, created_at, decided_at, decision_kind, decided_by
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, NULL, NULL, NULL)
        `).run(
          proposalId, input.contractId, input.candidateId, input.contractVersion, input.classification, input.state,
          input.title, input.summary, JSON.stringify(input.evidenceRefs),
          input.requestedAction === null ? null : JSON.stringify(input.requestedAction),
          input.estimatedCost === null ? null : JSON.stringify(input.estimatedCost),
          input.planDigest, input.expiresAt, input.at,
        );
        this.appendAudit({
          at: input.at, actor: "host:autonomy", eventType: "proposal.created", contractId: input.contractId,
          candidateId: input.candidateId, proposalId, contractVersion: input.contractVersion,
          reasonCode: input.state === "auto_authorized" ? "AUTO_AUTHORIZED" : "PENDING_OWNER",
          planDigest: input.planDigest,
        });
        this.db.prepare("UPDATE sf_autonomy_state SET consecutive_failures=0, updated_at=? WHERE contract_id=?").run(input.at, input.contractId);
        return this.getProposal(proposalId)!;
      });
      return okResult(out);
    } catch (error) {
      const code = error instanceof CompanionAutonomyError ? error.code : "AUTONOMY_CONFLICT";
      return errResult(code, "自主提案创建失败。");
    }
  }

  /**
   * Owner-only triage decision. Writes the decision fields and one audit row; NEVER issues a
   * grant, never creates a run and never calls a handler. expectedRevision is the CAS check.
   */
  decideProposal(
    proposalId: string,
    decision: CompanionAutonomyDecisionKind,
    expectedRevision: number,
    at?: string,
  ): DomainResult<CompanionAutonomyProposal> {
    if (decision !== "accept" && decision !== "reject" && decision !== "defer") {
      return errResult("AUTONOMY_INVALID", "无效的处理决定。");
    }
    const atIso = at ?? this.now();
    try {
      const out = inImmediateTx(this.db, () => {
        const p = this.getProposal(proposalId);
        if (!p) throw new CompanionAutonomyError("PROPOSAL_NOT_FOUND");
        if (p.state !== "pending_owner") throw new CompanionAutonomyError("PROPOSAL_CONFLICT");
        if (p.revision !== expectedRevision) throw new CompanionAutonomyError("PROPOSAL_CONFLICT");
        if (atIso >= p.expiresAt) throw new CompanionAutonomyError("PROPOSAL_EXPIRED");
        const nextState = decision === "accept" ? "accepted" : decision === "reject" ? "rejected" : "deferred";
        const res = this.db.prepare(`
          UPDATE sf_autonomy_proposals
             SET state=?, revision=revision+1, decided_at=?, decision_kind=?, decided_by='owner'
           WHERE proposal_id=? AND state='pending_owner' AND revision=?
        `).run(nextState, atIso, decision, proposalId, expectedRevision);
        if (Number(res.changes) !== 1) throw new CompanionAutonomyError("PROPOSAL_CONFLICT");
        const evt = decision === "accept" ? "proposal.accepted" : decision === "reject" ? "proposal.rejected" : "proposal.deferred";
        this.appendAudit({
          at: atIso, actor: "owner", eventType: evt, contractId: p.contractId,
          proposalId, contractVersion: p.contractVersion,
          reasonCode: decision === "accept" ? "OWNER_ACCEPT" : decision === "reject" ? "OWNER_REJECT" : "OWNER_DEFER",
          planDigest: p.planDigest,
        });
        return this.getProposal(proposalId)!;
      });
      return okResult(out);
    } catch (error) {
      const code = error instanceof CompanionAutonomyError ? error.code : "AUTONOMY_CONFLICT";
      return errResult(code, "自主提案处理失败。");
    }
  }

  /** Deferred -> pending_owner (owner re-points an item back to the inbox, nothing auto-promotes). */
  reopenDeferredProposal(proposalId: string, expectedRevision: number, at?: string): DomainResult<CompanionAutonomyProposal> {
    const atIso = at ?? this.now();
    try {
      const out = inImmediateTx(this.db, () => {
        const p = this.getProposal(proposalId);
        if (!p) throw new CompanionAutonomyError("PROPOSAL_NOT_FOUND");
        if (p.state !== "deferred") throw new CompanionAutonomyError("PROPOSAL_NOT_PENDING");
        if (p.revision !== expectedRevision) throw new CompanionAutonomyError("PROPOSAL_CONFLICT");
        const res = this.db.prepare(`
          UPDATE sf_autonomy_proposals
             SET state='pending_owner', revision=revision+1, decided_at=NULL, decision_kind=NULL, decided_by=NULL
           WHERE proposal_id=? AND state='deferred' AND revision=?
        `).run(proposalId, expectedRevision);
        if (Number(res.changes) !== 1) throw new CompanionAutonomyError("PROPOSAL_CONFLICT");
        return this.getProposal(proposalId)!;
      });
      return okResult(out);
    } catch (error) {
      const code = error instanceof CompanionAutonomyError ? error.code : "AUTONOMY_CONFLICT";
      return errResult(code, "自主提案重新打开失败。");
    }
  }

  // ── audit ────────────────────────────────────────────────────────────────

  private appendAudit(input: {
    readonly at: string;
    readonly actor: CompanionAutonomyAuditActor;
    readonly eventType: CompanionAutonomyAuditEventType;
    readonly contractId: string;
    readonly candidateId?: string | null;
    readonly proposalId?: string | null;
    readonly contractVersion: number;
    readonly reasonCode: string;
    readonly planDigest?: string | null;
    readonly evidenceRef?: string | null;
    readonly grantRef?: string | null;
    readonly invocationAuditId?: string | null;
  }): string {
    if (!(COMPANION_AUTONOMY_AUDIT_EVENT_TYPES as readonly string[]).includes(input.eventType)) {
      throw new CompanionAutonomyError("AUTONOMY_AUDIT_FAILED");
    }
    const last = this.db.prepare("SELECT hash FROM sf_autonomy_audit ORDER BY seq DESC LIMIT 1").get() as Row | undefined;
    const prevHash = last ? String(last.hash) : COMPANION_AUTONOMY_AUDIT_GENESIS_HASH;
    const auditId = companionAutonomyId("aau", Date.parse(input.at));
    const hash = companionAutonomyAuditHash({
      auditId,
      at: input.at,
      actor: input.actor,
      eventType: input.eventType,
      contractId: input.contractId,
      candidateId: input.candidateId ?? null,
      proposalId: input.proposalId ?? null,
      contractVersion: input.contractVersion,
      reasonCode: input.reasonCode,
      planDigest: input.planDigest ?? null,
      evidenceRef: input.evidenceRef ?? null,
      grantRef: input.grantRef ?? null,
      invocationAuditId: input.invocationAuditId ?? null,
      prevHash,
    });
    this.db.prepare(`
      INSERT INTO sf_autonomy_audit(
        audit_id, at, actor, event_type, contract_id, candidate_id, proposal_id, contract_version,
        reason_code, plan_digest, evidence_ref, grant_ref, invocation_audit_id, event_key, prev_hash, hash
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      auditId, input.at, input.actor, input.eventType, input.contractId,
      input.candidateId ?? null, input.proposalId ?? null, input.contractVersion, input.reasonCode,
      input.planDigest ?? null, input.evidenceRef ?? null, input.grantRef ?? null,
      input.invocationAuditId ?? null, auditId, prevHash, hash,
    );
    return auditId;
  }

  listAudit(contractId?: string): CompanionAutonomyAuditRow[] {
    const rows = contractId
      ? this.db.prepare("SELECT * FROM sf_autonomy_audit WHERE contract_id=? ORDER BY seq ASC").all(contractId) as Row[]
      : this.db.prepare("SELECT * FROM sf_autonomy_audit ORDER BY seq ASC").all() as Row[];
    return rows.map(mapAudit);
  }

  verifyAuditChain(): { readonly ok: boolean; readonly count: number; readonly brokenAt?: number } {
    const rows = this.db.prepare("SELECT * FROM sf_autonomy_audit ORDER BY seq ASC").all() as Row[];
    let prev = COMPANION_AUTONOMY_AUDIT_GENESIS_HASH;
    for (const row of rows) {
      const a = mapAudit(row);
      const expected = companionAutonomyAuditHash({
        auditId: a.auditId, at: a.at, actor: a.actor, eventType: a.eventType,
        contractId: a.contractId, candidateId: a.candidateId, proposalId: a.proposalId,
        contractVersion: a.contractVersion, reasonCode: a.reasonCode, planDigest: a.planDigest,
        evidenceRef: a.evidenceRef, grantRef: a.grantRef, invocationAuditId: a.invocationAuditId,
        prevHash: a.prevHash,
      });
      if (a.prevHash !== prev || a.hash !== expected) return { ok: false, count: rows.length, brokenAt: a.seq };
      prev = a.hash;
    }
    return { ok: true, count: rows.length };
  }
}

/** Shared helper for the inbox service/test: whitelist copy -> the exact owner-facing view. */
export function toCompanionAutonomyProposalView(p: CompanionAutonomyProposal): import("../domain/companion-autonomy.ts").CompanionAutonomyProposalView {
  return {
    proposalId: p.proposalId,
    contractId: p.contractId,
    classification: p.classification,
    state: p.state,
    title: p.title,
    summary: p.summary,
    evidenceRefs: p.evidenceRefs,
    requestedAction: p.requestedAction,
    estimatedCost: p.estimatedCost,
    expiresAt: p.expiresAt,
    revision: p.revision,
    createdAt: p.createdAt,
    decidedAt: p.decidedAt,
    decisionKind: p.decisionKind,
  };
}
