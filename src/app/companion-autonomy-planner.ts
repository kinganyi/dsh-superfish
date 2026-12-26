/**
 * CompanionPlanner contract for the P5-A-0 shadow-proposal slice.
 *
 * A verified local source can produce a taste proposal for owner review, never execution.
 * Without such evidence the planner stays idle. A model
 * string is always untrusted data; unknown fields are rejected; the host never trusts the
 * planner's own `classification`.
 */
import {
  COMPANION_AUTONOMY_ACTION_KINDS,
  COMPANION_AUTONOMY_CLASSIFICATIONS,
  COMPANION_AUTONOMY_LIMITS,
  COMPANION_AUTONOMY_SCHEMA,
  classifyCompanionAutonomyOriginal,
  companionAutonomyClassificationLabel,
  evaluateCompanionAutonomyActionGate,
  type CompanionAutonomyClassification,
  type CompanionAutonomyContract,
  type CompanionAutonomyEstimatedCost,
  type CompanionAutonomyExpectedEvidence,
  type CompanionAutonomyOriginalEvidenceLookup,
  type CompanionAutonomyPlan,
  type CompanionAutonomyRequestedAction,
  type CompanionAutonomySourceRef,
} from "../domain/companion-autonomy.ts";

/** Facts handed to the injected planner; deliberately content-free (ids only, no raw text). */
export interface CompanionAutonomyPlanInput {
  readonly candidateId: string;
  readonly contractId: string;
  readonly contractVersion: number;
  readonly sourceSeqFrom: number;
  readonly sourceSeqTo: number;
  readonly sourceRefs: readonly CompanionAutonomySourceRef[];
  readonly allowedActions: readonly string[];
  readonly allowedTargets: readonly string[];
  readonly allowedCapabilityIds: readonly string[];
  readonly allowInScopeExtra: boolean;
  readonly allowOriginalContinue: boolean;
  readonly now: string;
}

export interface CompanionAutonomyPlannerPort {
  /** May be sync or async. Anything outside `p5a.plan.v1` is PLAN_INVALID (never retried). */
  plan(input: CompanionAutonomyPlanInput): unknown | Promise<unknown>;
}

export type CompanionAutonomyPlanValidation =
  | { readonly ok: true; readonly plan: CompanionAutonomyPlan }
  | { readonly ok: false; readonly code: "PLAN_INVALID" };

const PLAN_KEYS = [
  "schema", "candidateId", "contractId", "contractVersion", "classification",
  "summary", "evidenceRefs", "nextAction", "expectedEvidence", "estimatedCost",
] as const;

const MAX_PLAN_BYTES = COMPANION_AUTONOMY_LIMITS.planJsonMaxBytes;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPlainString(value: unknown): value is string {
  return typeof value === "string" && value.isWellFormed() && value.length <= 512;
}

function isEvidenceRef(value: unknown): value is CompanionAutonomySourceRef {
  if (!isPlainRecord(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== 3 || keys.some((k) => k !== "kind" && k !== "id" && k !== "revision")) return false;
  if (typeof value.kind !== "string" || !/^[a-z][a-z0-9_]{0,31}$/.test(value.kind)) return false;
  if (typeof value.id !== "string" || value.id.length < 1 || value.id.length > 256 || value.id.trim() !== value.id) return false;
  if (typeof value.revision !== "number" || !Number.isSafeInteger(value.revision) || value.revision < 1) return false;
  return true;
}

function isRequestedAction(value: unknown): value is CompanionAutonomyRequestedAction {
  if (!isPlainRecord(value)) return false;
  if (Object.keys(value).some((k) => k !== "actionKind" && k !== "targetId")) return false;
  if (typeof value.actionKind !== "string" || !(COMPANION_AUTONOMY_ACTION_KINDS as readonly string[]).includes(value.actionKind)) return false;
  if (typeof value.targetId !== "string" || value.targetId.length < 1 || value.targetId.length > 128 || value.targetId.trim() !== value.targetId) return false;
  return true;
}

function isExpectedEvidence(value: unknown): value is CompanionAutonomyExpectedEvidence {
  if (!isPlainRecord(value)) return false;
  if (Object.keys(value).some((k) => k !== "kind" && k !== "ref")) return false;
  if (typeof value.kind !== "string" || !["kr_delivery", "delegation_transition", "event"].includes(value.kind)) return false;
  if (typeof value.ref !== "string" || value.ref.length < 1 || value.ref.length > 256) return false;
  return true;
}

function isEstimatedCost(value: unknown): value is CompanionAutonomyEstimatedCost {
  if (!isPlainRecord(value)) return false;
  if (Object.keys(value).some((k) => k !== "modelCalls" && k !== "dispatches" && k !== "toolCalls")) return false;
  for (const k of ["modelCalls", "dispatches", "toolCalls"]) {
    const v = value[k];
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0 || v > 16) return false;
  }
  return true;
}

/**
 * Strict `p5a.plan.v1` validation: exact key set (unknown field → reject), ≤4 KiB, closed enums,
 * bounded summary, non-empty evidence for non-no_action, optional nullable action/evidence/cost.
 * It never throws and never echoes the raw payload in its result.
 */
export function validateCompanionAutonomyPlanOutput(
  raw: unknown,
  expected: { readonly candidateId: string; readonly contractId: string; readonly contractVersion: number },
): CompanionAutonomyPlanValidation {
  try {
    if (!isPlainRecord(raw)) return { ok: false, code: "PLAN_INVALID" };
    let serialized: string;
    try { serialized = JSON.stringify(raw); } catch { return { ok: false, code: "PLAN_INVALID" }; }
    if (typeof serialized !== "string" || Buffer.byteLength(serialized, "utf8") > MAX_PLAN_BYTES) {
      return { ok: false, code: "PLAN_INVALID" };
    }
    const keys = Object.keys(raw);
    if (keys.length !== PLAN_KEYS.length || keys.some((k) => !(PLAN_KEYS as readonly string[]).includes(k))) {
      return { ok: false, code: "PLAN_INVALID" };
    }
    if (raw.schema !== COMPANION_AUTONOMY_SCHEMA) return { ok: false, code: "PLAN_INVALID" };
    if (raw.candidateId !== expected.candidateId || raw.contractId !== expected.contractId) return { ok: false, code: "PLAN_INVALID" };
    if (raw.contractVersion !== expected.contractVersion) return { ok: false, code: "PLAN_INVALID" };
    if (typeof raw.classification !== "string"
      || !(COMPANION_AUTONOMY_CLASSIFICATIONS as readonly string[]).includes(raw.classification)) {
      return { ok: false, code: "PLAN_INVALID" };
    }
    const classification = raw.classification as CompanionAutonomyClassification;
    if (typeof raw.summary !== "string") return { ok: false, code: "PLAN_INVALID" };
    const summary = raw.summary.replace(/\s+/g, " ").trim();
    if (summary.length < 1 || summary.length > COMPANION_AUTONOMY_LIMITS.summaryMax) return { ok: false, code: "PLAN_INVALID" };
    if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(summary)) return { ok: false, code: "PLAN_INVALID" };
    if (!Array.isArray(raw.evidenceRefs) || raw.evidenceRefs.length > COMPANION_AUTONOMY_LIMITS.maxEvidenceRefs) {
      return { ok: false, code: "PLAN_INVALID" };
    }
    if (!raw.evidenceRefs.every(isEvidenceRef)) return { ok: false, code: "PLAN_INVALID" };
    if (classification !== "no_action" && raw.evidenceRefs.length < 1) return { ok: false, code: "PLAN_INVALID" };
    if (raw.nextAction !== null && !isRequestedAction(raw.nextAction)) return { ok: false, code: "PLAN_INVALID" };
    if (raw.expectedEvidence !== null && !isExpectedEvidence(raw.expectedEvidence)) return { ok: false, code: "PLAN_INVALID" };
    if (raw.estimatedCost !== null && !isEstimatedCost(raw.estimatedCost)) return { ok: false, code: "PLAN_INVALID" };
    if (classification === "no_action" && raw.nextAction !== null) return { ok: false, code: "PLAN_INVALID" };
    const plan: CompanionAutonomyPlan = {
      schema: COMPANION_AUTONOMY_SCHEMA,
      candidateId: expected.candidateId,
      contractId: expected.contractId,
      contractVersion: expected.contractVersion,
      classification,
      summary,
      evidenceRefs: raw.evidenceRefs as CompanionAutonomySourceRef[],
      nextAction: raw.nextAction as CompanionAutonomyRequestedAction | null,
      expectedEvidence: raw.expectedEvidence as CompanionAutonomyExpectedEvidence | null,
      estimatedCost: raw.estimatedCost as CompanionAutonomyEstimatedCost | null,
    };
    return { ok: true, plan };
  } catch {
    return { ok: false, code: "PLAN_INVALID" };
  }
}

/**
 * Host-side disposition. The model's `classification` is never trusted: continue_original can
 * only become auto_authorized when host classifyOriginal() finds a live owner-authored
 * obligation at the same revision AND the action passes the contract whitelist (ADM-08) AND
 * the contract allows continue. in_scope_extra is auto only when allowInScopeExtra===true.
 * Every other case is pending_owner. Never auto-authorizes in the default-off configuration.
 */
export function decideCompanionAutonomyProposalState(
  plan: CompanionAutonomyPlan,
  contract: Pick<CompanionAutonomyContract,
    "allowedActions" | "allowedTargets" | "allowInScopeExtra" | "allowOriginalContinue">,
  lookup: CompanionAutonomyOriginalEvidenceLookup | null | undefined,
): "pending_owner" | "auto_authorized" {
  if (plan.classification === "continue_original") {
    if (contract.allowOriginalContinue !== true) return "pending_owner";
    if (!classifyCompanionAutonomyOriginal(plan.evidenceRefs, lookup)) return "pending_owner";
    if (!evaluateCompanionAutonomyActionGate(contract, plan.nextAction).ok) return "pending_owner";
    return "auto_authorized";
  }
  if (plan.classification === "in_scope_extra" && contract.allowInScopeExtra === true) {
    if (evaluateCompanionAutonomyActionGate(contract, plan.nextAction).ok) return "auto_authorized";
  }
  return "pending_owner";
}

export interface TasteReviewPort {
  periodicReview(messageId: string): { proposalId: string; status: string; evidenceQuote: string } | null;
}
/** Only source ids from the host are accepted. The review service resolves the owner's
 * persisted utterance and submits through the same admission gate as turn reflection. */
export function createCompanionTastePlanner(review?: TasteReviewPort): CompanionAutonomyPlannerPort {
  return {
    plan(input: CompanionAutonomyPlanInput): CompanionAutonomyPlan {
      if (review) for (const ref of input.sourceRefs) {
        if (!isEvidenceRef(ref) || ref.kind !== "home_message" || ref.revision !== 1) continue;
        const p = review.periodicReview(ref.id);
        if (p?.status !== "proposed" || !p.evidenceQuote.trim()) continue;
        const quote = p.evidenceQuote.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 120).toWellFormed();
        return { schema: COMPANION_AUTONOMY_SCHEMA, candidateId: input.candidateId, contractId: input.contractId,
          contractVersion: input.contractVersion, classification: "needs_owner", summary: `待确认的反馈：「${quote}」`,
          evidenceRefs: [ref], nextAction: null, expectedEvidence: { kind: "event", ref: p.proposalId }, estimatedCost: null };
      }
      return {
        schema: COMPANION_AUTONOMY_SCHEMA,
        candidateId: input.candidateId,
        contractId: input.contractId,
        contractVersion: input.contractVersion,
        classification: "no_action",
        summary: `${companionAutonomyClassificationLabel("no_action")}（没有可核对的偏好原话）`,
        evidenceRefs: [],
        nextAction: null,
        expectedEvidence: null,
        estimatedCost: null,
      };
    },
  };
}

// Retain the original import name for existing host wiring. Inject the home service at composition time.
export const createCompanionAutonomyNoopPlanner = createCompanionTastePlanner;
export { companionAutonomyClassificationLabel };
