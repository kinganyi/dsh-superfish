import { createHash, randomUUID } from "node:crypto";
import { canonicalJson } from "../events-hashchain.ts";
import { isRecord, isText, type CapabilityDescriptor } from "./capability-catalog.ts";
import { evaluatePolicy, type PolicyDecision, type PolicyRule, type TicketProof } from "./pdp.ts";
import type { PolicyEffect } from "./risk-taxonomy.ts";

export interface CapabilityAuditEntry {
  auditId: string;
  phase: "intent" | "result" | "denied" | "approval_required" | "catalog_drift";
  capabilityId: string;
  actorBotId?: string;
  onBehalfOf?: string;
  sessionUid?: string;
  decision?: PolicyEffect;
  reasonCode: string;
  matchedRuleId?: string;
  ticketId?: string;
  argsSha256?: string;
  argKeys?: string[];
  executed: boolean;
  execOk?: boolean;
  durationMs?: number;
  recordedBy: string;
  delegationRef: string;
  createdAt: string;
}

export interface CapabilityRequest {
  capabilityId: string;
  actorBotId: string;
  onBehalfOf?: string;
  sessionUid?: string;
  delegationRef: string;
  scopes: string[];
  args: Record<string, unknown>;
  ticketId?: string;
}

export interface PolicyEnforcementDeps {
  store: {
    get(id: string): CapabilityDescriptor | undefined;
    getRules(): PolicyRule[];
    insertAudit(entry: CapabilityAuditEntry): void;
  };
  /** Trusted, pure adapter for ApprovalTicketStore.actionDigest; defaults to SHA-256 of canonical JSON. */
  computeActionDigest?: (capabilityId: string, args: Record<string, unknown>) => string;
  /** A trusted, synchronous verify-and-consume operation. Never a client assertion. */
  verifyTicket(ticketId: string, expected: {
    capabilityId: string; argsSha256: string; actorBotId: string; onBehalfOf?: string;
  }): TicketProof;
}

export class CapabilityDeniedError extends Error {
  override readonly name = "CapabilityDeniedError";
  constructor(readonly code: string, readonly decision?: PolicyDecision) { super("未获授权，操作未执行"); }
}
export class CapabilityApprovalRequiredError extends Error {
  override readonly name = "CapabilityApprovalRequiredError";
  constructor(readonly code: string, readonly decision: PolicyDecision) { super("需要人工确认后才能执行"); }
}
/** Never report a completed side effect as a retryable pre-execution denial. */
export class CapabilityResultAuditError extends Error {
  override readonly name = "CapabilityResultAuditError";
  readonly code = "RESULT_AUDIT_UNAVAILABLE";
  readonly executed = true;
  constructor() { super("操作已执行，但结果未能记录，请勿重复执行"); }
}

export class PolicyEnforcementPoint {
  constructor(private readonly deps: PolicyEnforcementDeps) {}

  async execute<T>(req: CapabilityRequest, handler: (args: Record<string, unknown>) => Promise<T>): Promise<T> {
    const { capabilityId, actorBotId, onBehalfOf, sessionUid, delegationRef, ticketId, args } = req;
    const { store } = this.deps;
    if (!isText(delegationRef) || !isText(actorBotId) || !isText(capabilityId) || !Array.isArray(req.scopes)) {
      throw new CapabilityDeniedError("INVALID_INVOCATION");
    }
    const scopes = [...req.scopes];
    let snapshot: Record<string, unknown>;
    let argsSha256: string;
    let argKeys: string[];
    try {
      if (!isRecord(args)) throw new TypeError();
      // Execute only the JSON that was actually verified. No mutable caller reference survives.
      const json = canonicalJson(args);
      snapshot = JSON.parse(json);
      argsSha256 = this.deps.computeActionDigest
        ? this.deps.computeActionDigest(capabilityId, snapshot)
        : createHash("sha256").update(json).digest("hex");
      argKeys = Object.keys(args).slice(0, 20);
    } catch {
      throw new CapabilityDeniedError("INVALID_ARGUMENTS");
    }
    let ticketProof: TicketProof | undefined;
    if (isText(ticketId)) {
      try {
        ticketProof = this.deps.verifyTicket(ticketId, { capabilityId, argsSha256, actorBotId, onBehalfOf });
      } catch {
        ticketProof = { valid: false };
      }
    }
    let decision: PolicyDecision;
    try {
      decision = evaluatePolicy({
        capability: store.get(capabilityId), rules: store.getRules(), actorBotId, onBehalfOf, sessionUid,
        scopes, argsSha256, ticketId, ticketProof, nowMs: Date.now(),
      });
    } catch {
      decision = { decision: "deny", reasonCode: "POLICY_UNAVAILABLE", evaluatedRulesCount: 0 };
    }
    const callId = randomUUID();
    const audit = (phase: CapabilityAuditEntry["phase"], execOk?: boolean, durationMs?: number) => {
      store.insertAudit({
        auditId: `${callId}:${phase}`, phase, capabilityId, actorBotId, onBehalfOf, sessionUid, delegationRef,
        recordedBy: "capability_pep", decision: decision.decision, reasonCode: decision.reasonCode,
        matchedRuleId: decision.matchedRuleId, ticketId, argsSha256, argKeys,
        executed: phase === "result", execOk, durationMs, createdAt: new Date().toISOString(),
      });
    };
    if (decision.decision !== "allow") {
      const needsApproval = decision.decision === "require_approval";
      try { audit(needsApproval ? "approval_required" : "denied", false); } catch { /* No execution on either path. */ }
      if (needsApproval) throw new CapabilityApprovalRequiredError(decision.reasonCode, decision);
      throw new CapabilityDeniedError(decision.reasonCode, decision);
    }
    try { audit("intent"); } catch { throw new CapabilityDeniedError("AUDIT_UNAVAILABLE"); }
    const started = performance.now();
    let ok = false;
    try {
      const output = await handler(snapshot);
      ok = true;
      return output;
    } finally {
      try { audit("result", ok, Math.round(performance.now() - started)); }
      catch {
        // Preserve any original handler error. No result, argument value or error text enters the ledger.
        if (ok) throw new CapabilityResultAuditError();
      }
    }
  }
}
