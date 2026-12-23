/**
 * Companion autonomy shadow-proposal contracts (control database, migration 0045 / v60, P5-A-0).
 *
 * This is the *shadow-proposal only* MVP: a deterministic PulseScheduler turns a real
 * `sf_events` change into an AutonomyCandidate, an injected (test-only fake) planner writes a
 * PlanProposal, and the owner-only ProposalInbox can record an accept/reject/defer decision.
 * There is NO execution path in this slice: no run table, no grant, no model provider.
 *
 * All ids are non-credential ULID-style ids. All enums are closed. No field holds a prompt,
 * secret, raw model output or arbitrary text beyond the bounded, redacted title/summary pair.
 */
import { sha256Hex } from "./hashing.ts";
import { canonicalJson } from "./events-hashchain.ts";
import { generateUlid } from "./ids.ts";

export const COMPANION_AUTONOMY_SCHEMA = "p5a.plan.v1" as const;

export const COMPANION_AUTONOMY_LIMITS = Object.freeze({
  listDefaultLimit: 20,
  listMaxLimit: 100,
  titleMax: 160,
  summaryMax: 240,
  planJsonMaxBytes: 4096,
  candidateTtlMs: 5 * 60 * 1000,
  proposalTtlMs: 24 * 60 * 60 * 1000,
  maxCandidatesPerTick: 1,
  maxOpenProposalsPerContract: 20,
  maxPlansPerHour: 3,
  maxConsecutivePlanInvalid: 3,
  maxEvidenceRefs: 16,
} as const);

export const COMPANION_AUTONOMY_CONTRACT_STATES = Object.freeze([
  "active",
  "paused",
  "revoked",
  "expired",
] as const);
export type CompanionAutonomyContractState = (typeof COMPANION_AUTONOMY_CONTRACT_STATES)[number];

export const COMPANION_AUTONOMY_CANDIDATE_STATES = Object.freeze([
  "new",
  "planning",
  "proposed",
  "discarded",
  "expired",
] as const);
export type CompanionAutonomyCandidateState = (typeof COMPANION_AUTONOMY_CANDIDATE_STATES)[number];

export const COMPANION_AUTONOMY_PROPOSAL_STATES = Object.freeze([
  "pending_owner",
  "auto_authorized",
  "accepted",
  "rejected",
  "deferred",
  "expired",
  "withdrawn",
] as const);
export type CompanionAutonomyProposalState = (typeof COMPANION_AUTONOMY_PROPOSAL_STATES)[number];

export const COMPANION_AUTONOMY_CLASSIFICATIONS = Object.freeze([
  "continue_original",
  "in_scope_extra",
  "out_of_scope_improvement",
  "needs_owner",
  "no_action",
] as const);
export type CompanionAutonomyClassification = (typeof COMPANION_AUTONOMY_CLASSIFICATIONS)[number];

export const COMPANION_AUTONOMY_ACTION_KINDS = Object.freeze(["wake_session", "call_capability"] as const);
export type CompanionAutonomyActionKind = (typeof COMPANION_AUTONOMY_ACTION_KINDS)[number];

export const COMPANION_AUTONOMY_DECISION_KINDS = Object.freeze(["accept", "reject", "defer"] as const);
export type CompanionAutonomyDecisionKind = (typeof COMPANION_AUTONOMY_DECISION_KINDS)[number];

export const COMPANION_AUTONOMY_TICK_SKIPS = Object.freeze([
  "disabled",
  "no_contract",
  "quiet",
  "no_new_fact",
  "budget_empty",
  "busy",
  "stopped",
  "candidate_created",
] as const);
export type CompanionAutonomyTickSkip = (typeof COMPANION_AUTONOMY_TICK_SKIPS)[number];

/** Append-only audit event vocabulary used by the P5-A-0 shadow slice. */
export const COMPANION_AUTONOMY_AUDIT_EVENT_TYPES = Object.freeze([
  "contract.created",
  "contract.paused",
  "contract.revoked",
  "contract.expired",
  "tick.skipped",
  "candidate.created",
  "candidate.discarded",
  "plan.rejected",
  "proposal.created",
  "proposal.accepted",
  "proposal.rejected",
  "proposal.deferred",
  "proposal.withdrawn",
  "proposal.expired",
] as const);
export type CompanionAutonomyAuditEventType = (typeof COMPANION_AUTONOMY_AUDIT_EVENT_TYPES)[number];

export const COMPANION_AUTONOMY_AUDIT_ACTORS = Object.freeze(["owner", "host:autonomy"] as const);
export type CompanionAutonomyAuditActor = (typeof COMPANION_AUTONOMY_AUDIT_ACTORS)[number];

/**
 * The default `allowedEvents` whitelist (§2.4): real change events only (delivery / delegation /
 * patrol / approval), never heartbeat or self-generated noise. A contract can narrow this list
 * with its own `allowedEvents` but can never add anything outside this closed default.
 */
export const COMPANION_AUTONOMY_DEFAULT_ALLOWED_EVENTS = Object.freeze([
  "project.kr_delivery_submitted",
  "project.kr_delivery_rejected",
  "project.kr_delivery_accepted",
  "project.kr_delivery_verified",
  "project.kr_delivery_denied",
  "project.kr_delivery_withdrawn",
  "delegation.created",
  "delegation.resumed",
  "delegation.timeout",
  "delegation.assignment_dispatched",
  "delegation.followup_dispatched",
  "patrol.followup.created",
  "patrol.followup.urged",
  "approval.high_risk_decided",
] as const);

export interface CompanionAutonomyBudget {
  readonly maxPlansPerDay: number;
  readonly maxPlansPerHour?: number;
  readonly maxDispatchesPerDay?: number;
  readonly maxToolCallsPerDay?: number;
  readonly maxTokensPerDay?: number;
  readonly maxWallClockMsPerDay?: number;
  readonly maxTotalDispatches?: number;
}

export interface CompanionAutonomyQuietWindow {
  readonly start: string;
  readonly end: string;
  readonly timezone: string;
}

export interface CompanionAutonomyContract {
  readonly contractId: string;
  readonly ownerId: string;
  readonly projectId: string;
  readonly streamId: string | null;
  readonly state: CompanionAutonomyContractState;
  readonly contractVersion: number;
  readonly allowedActions: readonly string[];
  readonly allowedCapabilityIds: readonly string[];
  readonly allowedTargets: readonly string[];
  readonly allowedEvents: readonly string[];
  readonly allowInScopeExtra: boolean;
  readonly allowOriginalContinue: boolean;
  readonly budget: CompanionAutonomyBudget;
  readonly quiet: CompanionAutonomyQuietWindow;
  readonly expiresAt: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly stoppedAt: string | null;
  readonly stopReason: string | null;
}

export interface CompanionAutonomyState {
  readonly contractId: string;
  readonly lastEventSeq: number;
  readonly consecutiveFailures: number;
  readonly stopEpoch: number;
  readonly plansDayKey: string | null;
  readonly plansUsed: number;
  readonly plansHourKey: string | null;
  readonly plansHourUsed: number;
  readonly updatedAt: string;
}

export interface CompanionAutonomySourceRef {
  readonly kind: string;
  readonly id: string;
  readonly revision: number;
}

export interface CompanionAutonomyCandidate {
  readonly candidateId: string;
  readonly contractId: string;
  readonly contractVersion: number;
  readonly candidateKey: string;
  readonly sourceSeqFrom: number;
  readonly sourceSeqTo: number;
  readonly sourceRefs: readonly CompanionAutonomySourceRef[];
  readonly state: CompanionAutonomyCandidateState;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly proposalId: string | null;
}

export interface CompanionAutonomyRequestedAction {
  readonly actionKind: CompanionAutonomyActionKind;
  readonly targetId: string;
}

export interface CompanionAutonomyEstimatedCost {
  readonly modelCalls: number;
  readonly dispatches: number;
  readonly toolCalls: number;
}

export interface CompanionAutonomyExpectedEvidence {
  readonly kind: "kr_delivery" | "delegation_transition" | "event";
  readonly ref: string;
}

export interface CompanionAutonomyPlan {
  readonly schema: typeof COMPANION_AUTONOMY_SCHEMA;
  readonly candidateId: string;
  readonly contractId: string;
  readonly contractVersion: number;
  readonly classification: CompanionAutonomyClassification;
  readonly summary: string;
  readonly evidenceRefs: readonly CompanionAutonomySourceRef[];
  readonly nextAction: CompanionAutonomyRequestedAction | null;
  readonly expectedEvidence: CompanionAutonomyExpectedEvidence | null;
  readonly estimatedCost: CompanionAutonomyEstimatedCost | null;
}

export interface CompanionAutonomyProposal {
  readonly proposalId: string;
  readonly contractId: string;
  readonly candidateId: string;
  readonly contractVersion: number;
  readonly classification: CompanionAutonomyClassification;
  readonly state: CompanionAutonomyProposalState;
  readonly title: string;
  readonly summary: string;
  readonly evidenceRefs: readonly CompanionAutonomySourceRef[];
  readonly requestedAction: CompanionAutonomyRequestedAction | null;
  readonly estimatedCost: CompanionAutonomyEstimatedCost | null;
  readonly planDigest: string;
  readonly expiresAt: string;
  readonly revision: number;
  readonly createdAt: string;
  readonly decidedAt: string | null;
  readonly decisionKind: CompanionAutonomyDecisionKind | null;
  readonly decidedBy: string | null;
}

/**
 * The only public proposal shape sent to the owner inbox. A whitelist copy: no plan prompt,
 * no raw model output, no owner id or secret. Exactly the fields the design allows showing.
 */
export interface CompanionAutonomyProposalView {
  readonly proposalId: string;
  readonly contractId: string;
  readonly classification: CompanionAutonomyClassification;
  readonly state: CompanionAutonomyProposalState;
  readonly title: string;
  readonly summary: string;
  readonly evidenceRefs: readonly CompanionAutonomySourceRef[];
  readonly requestedAction: CompanionAutonomyRequestedAction | null;
  readonly estimatedCost: CompanionAutonomyEstimatedCost | null;
  readonly expiresAt: string;
  readonly revision: number;
  readonly createdAt: string;
  readonly decidedAt: string | null;
  readonly decisionKind: CompanionAutonomyDecisionKind | null;
}

export interface CompanionAutonomyAuditRow {
  readonly seq: number;
  readonly auditId: string;
  readonly at: string;
  readonly actor: CompanionAutonomyAuditActor;
  readonly eventType: CompanionAutonomyAuditEventType;
  readonly contractId: string;
  readonly candidateId: string | null;
  readonly proposalId: string | null;
  readonly contractVersion: number;
  readonly reasonCode: string;
  readonly planDigest: string | null;
  readonly evidenceRef: string | null;
  readonly grantRef: string | null;
  readonly invocationAuditId: string | null;
  readonly prevHash: string;
  readonly hash: string;
}

export class CompanionAutonomyError extends Error {
  readonly code: string;
  constructor(code: string, message?: string) {
    super(message ?? code);
    this.name = "CompanionAutonomyError";
    this.code = code;
  }
}

export const COMPANION_AUTONOMY_MESSAGES: Readonly<Record<string, string>> = Object.freeze({
  AUTONOMY_INVALID: "自主推进影子提案无效。",
  AUTONOMY_NOT_FOUND: "没有找到这个自主推进记录。",
  AUTONOMY_CONFLICT: "自主推进记录已发生变化，请刷新后再试。",
  PROPOSAL_NOT_FOUND: "没有找到这条自主提案。",
  PROPOSAL_CONFLICT: "这条提案已变化，不能按当前版本处理。",
  PROPOSAL_NOT_PENDING: "这条提案已不在待主人决定的状态。",
  PROPOSAL_EXPIRED: "这条提案已过期。",
  AUTONOMY_UNAVAILABLE: "自主推进影子提案服务不可用。",
});

export function companionAutonomyMessage(code: string): string {
  return COMPANION_AUTONOMY_MESSAGES[code] ?? "自主推进影子提案操作未完成。";
}

/** A non-credential ULID-style id body: prefix + 26 Crockford chars (same shape as nextId). */
export function companionAutonomyId(prefix: string, nowMs: number = Date.now()): string {
  return `${prefix}_${generateUlid(nowMs)}`;
}

const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function isValidCompanionAutonomyQuietTime(value: unknown): boolean {
  if (typeof value !== "string") return false;
  return HHMM_RE.test(value);
}

export function isValidCompanionAutonomyTimezone(value: unknown): boolean {
  if (typeof value !== "string" || value.length < 1 || value.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value }).format(new Date(0));
    return true;
  } catch {
    return false;
  }
}

function localHourMinute(ms: number, timeZone: string): number | null {
  try {
    const fmt = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    const parts = fmt.formatToParts(new Date(ms));
    const hour = Number(parts.find((p) => p.type === "hour")?.value);
    const minute = Number(parts.find((p) => p.type === "minute")?.value);
    if (!Number.isInteger(hour) || !Number.isInteger(minute)) return null;
    return hour * 60 + minute;
  } catch {
    return null;
  }
}

/** True when `ms` is inside the contract-timezone [start, end) quiet window. start==end = no window. */
export function isCompanionAutonomyQuietTime(quiet: CompanionAutonomyQuietWindow, ms: number): boolean {
  if (!isValidCompanionAutonomyQuietTime(quiet.start) || !isValidCompanionAutonomyQuietTime(quiet.end)) return false;
  if (quiet.start === quiet.end) return false;
  const current = localHourMinute(ms, quiet.timezone);
  if (current === null) return false;
  const [sh, sm] = quiet.start.split(":").map(Number);
  const [eh, em] = quiet.end.split(":").map(Number);
  const start = sh * 60 + sm;
  const end = eh * 60 + em;
  if (start < end) return current >= start && current < end;
  return current >= start || current < end;
}

/** Contract-timezone day key (YYYY-MM-DD); never the host locale. */
export function companionAutonomyDayKey(ms: number, timeZone: string): string {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(new Date(ms));
    const y = parts.find((p) => p.type === "year")?.value;
    const m = parts.find((p) => p.type === "month")?.value;
    const d = parts.find((p) => p.type === "day")?.value;
    return `${y}-${m}-${d}`;
  } catch {
    return new Date(ms).toISOString().slice(0, 10);
  }
}

/** Contract-timezone hour key (day + hour). */
export function companionAutonomyHourKey(ms: number, timeZone: string): string {
  const minuteOfDay = localHourMinute(ms, timeZone);
  const hour = minuteOfDay === null ? 0 : Math.floor(minuteOfDay / 60);
  return `${companionAutonomyDayKey(ms, timeZone)}T${String(hour).padStart(2, "0")}`;
}

/** candidate_key = sha256(contract|contractVersion|from_seq|to_seq|canonical source refs). */
export function buildCompanionAutonomyCandidateKey(input: {
  readonly contractId: string;
  readonly contractVersion: number;
  readonly sourceSeqFrom: number;
  readonly sourceSeqTo: number;
  readonly sourceRefs: readonly CompanionAutonomySourceRef[];
}): string {
  const refs = [...input.sourceRefs].map((r) => ({ k: r.kind, i: r.id, r: r.revision })).sort((a, b) =>
    a.k === b.k ? (a.i < b.i ? -1 : a.i > b.i ? 1 : a.r - b.r) : a.k < b.k ? -1 : 1);
  return sha256Hex(
    `${input.contractId}|${input.contractVersion}|${input.sourceSeqFrom}|${input.sourceSeqTo}|${canonicalJson(refs)}`,
  );
}

const CLASSIFICATION_LABELS: Readonly<Record<CompanionAutonomyClassification, string>> = Object.freeze({
  continue_original: "原委托接续",
  in_scope_extra: "合同内补充",
  out_of_scope_improvement: "范围外改进",
  needs_owner: "待主人决定",
  no_action: "无需动作",
});

export function companionAutonomyClassificationLabel(classification: CompanionAutonomyClassification): string {
  return CLASSIFICATION_LABELS[classification];
}

/** Deterministic, bounded host-built title for a proposal (never a free-form prompt). */
export function buildCompanionAutonomyProposalTitle(
  classification: CompanionAutonomyClassification,
  summary: string,
): string {
  const raw = `${CLASSIFICATION_LABELS[classification]}：${summary}`;
  const clean = raw.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, " ").trim();
  return clean.length <= COMPANION_AUTONOMY_LIMITS.titleMax
    ? clean
    : clean.slice(0, COMPANION_AUTONOMY_LIMITS.titleMax);
}

export type CompanionAutonomyActionGate =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: "AUTONOMY_ACTION_DENIED" };

/** ADM-08 (shadow slice): allowedActions must contain the exact action kind, target must be whitelisted. */
export function evaluateCompanionAutonomyActionGate(
  contract: Pick<CompanionAutonomyContract, "allowedActions" | "allowedTargets">,
  action: CompanionAutonomyRequestedAction | null,
): CompanionAutonomyActionGate {
  if (action === null) return { ok: false, code: "AUTONOMY_ACTION_DENIED" };
  if (!contract.allowedActions.includes(action.actionKind)) return { ok: false, code: "AUTONOMY_ACTION_DENIED" };
  if (!contract.allowedTargets.includes(action.targetId)) return { ok: false, code: "AUTONOMY_ACTION_DENIED" };
  return { ok: true };
}

export interface CompanionAutonomyOriginalEvidence {
  readonly ownerAuthored: boolean;
  readonly terminal: boolean;
  readonly revision: number;
}

export type CompanionAutonomyOriginalEvidenceLookup = (
  ref: CompanionAutonomySourceRef,
) => CompanionAutonomyOriginalEvidence | null;

/**
 * Host-side `classifyOriginal()` — the model's own classification is never trusted. A
 * continue_original plan may auto-authorize only when at least one cited evidence ref maps to a
 * live owner-authored obligation at the same revision. Anything else is pending_owner.
 */
export function classifyCompanionAutonomyOriginal(
  refs: readonly CompanionAutonomySourceRef[],
  lookup: CompanionAutonomyOriginalEvidenceLookup | null | undefined,
): boolean {
  if (typeof lookup !== "function") return false;
  for (const ref of refs) {
    try {
      const evidence = lookup(ref);
      if (evidence && evidence.ownerAuthored === true && evidence.terminal === false && evidence.revision === ref.revision) {
        return true;
      }
    } catch {
      /* lookup failure is simply NOT_ORIGINAL */
    }
  }
  return false;
}

/** Audit row hash: sha256(canonical JSON of every semantic field + prev_hash). */
export function companionAutonomyAuditHash(input: {
  readonly auditId: string;
  readonly at: string;
  readonly actor: string;
  readonly eventType: string;
  readonly contractId: string;
  readonly candidateId: string | null;
  readonly proposalId: string | null;
  readonly contractVersion: number;
  readonly reasonCode: string;
  readonly planDigest: string | null;
  readonly evidenceRef: string | null;
  readonly grantRef: string | null;
  readonly invocationAuditId: string | null;
  readonly prevHash: string;
}): string {
  return sha256Hex(canonicalJson(input));
}

export const COMPANION_AUTONOMY_AUDIT_GENESIS_HASH = "0".repeat(64);
