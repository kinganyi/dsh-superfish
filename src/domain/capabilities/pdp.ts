import { isCapabilityId, isPolicyEffect, isScopeList, isText, type CapabilityDescriptor } from "./capability-catalog.ts";
import type { PolicyEffect } from "./risk-taxonomy.ts";

export interface PolicyRule {
  ruleId: string;
  capabilityPattern: string;
  effect: PolicyEffect;
  scopeFilter?: string[];
  requireTicket?: boolean;
  priority: number;
  enabled: boolean;
  // These fields record authorship, not filters on the current actor.
  actor?: string;
  onBehalfOf?: string;
  recordedBy?: string;
  delegationRef?: string;
}

/** From the trusted grants resolver only; absent bindings are unrestricted within its result. */
export type EffectiveGrant = ({ capabilityId: string; capabilityPattern?: never } | { capabilityPattern: string; capabilityId?: never }) & {
  grantId?: string;
  actorBotId?: string;
  onBehalfOf?: string;
  sessionUid?: string;
  argsSha256?: string;
  scopeFilter?: string[];
  enabled?: boolean;
  expiresAtMs?: number;
  priority?: number;
};

export interface TicketProof { valid: boolean; reason?: string }
export interface PolicyInput {
  capability: CapabilityDescriptor | undefined;
  actorBotId: string;
  onBehalfOf?: string;
  sessionUid?: string;
  scopes: string[];
  argsSha256: string;
  rules: PolicyRule[];
  grants?: EffectiveGrant[];
  ticketId?: string;
  ticketProof?: TicketProof;
  nowMs: number;
}
export interface PolicyDecision {
  decision: PolicyEffect;
  reasonCode: string;
  matchedRuleId?: string;
  evaluatedRulesCount: number;
}

export function isCapabilityPattern(value: unknown): value is string {
  return typeof value === "string" && isCapabilityId(value.endsWith(".*") ? value.slice(0, -2) : value);
}

function matches(pattern: string, id: string): boolean {
  if (!pattern.endsWith(".*")) return pattern === id;
  const prefix = pattern.slice(0, -2);
  return prefix.length > 0 && (id === prefix || id.startsWith(prefix + "."));
}

function needsTicket(rule: PolicyRule): boolean {
  return rule.requireTicket === true || rule.effect === "require_approval";
}

// Resolve ties independently of SQL row order: exact > longest prefix > stricter > stable ID.
function better(next: PolicyRule, current: PolicyRule | undefined, id: string): boolean {
  if (!current || next.priority !== current.priority) return !current || next.priority > current.priority;
  if (next.capabilityPattern !== current.capabilityPattern) {
    if (next.capabilityPattern === id || current.capabilityPattern === id) return next.capabilityPattern === id;
    return next.capabilityPattern.length > current.capabilityPattern.length;
  }
  if (needsTicket(next) !== needsTicket(current)) return needsTicket(next);
  return next.ruleId < current.ruleId;
}

/** Pure decision only. A proof is produced by the enforcement point, never by a request body. */
export function evaluatePolicy(input: PolicyInput): PolicyDecision {
  const cap = input.capability;
  let evaluatedRulesCount = 0;
  function result(decision: PolicyEffect, reasonCode: string, rule?: PolicyRule): PolicyDecision {
    return { decision, reasonCode, evaluatedRulesCount, ...(rule ? { matchedRuleId: rule.ruleId } : {}) };
  }
  if (!cap || cap.enabled !== true || !isCapabilityId(cap.id)) return result("deny", "CAPABILITY_UNKNOWN_OR_DISABLED");
  if (!isScopeList(input.scopes) || !isScopeList(cap.requiredScopes)) return result("deny", "REQUIRED_SCOPE_MISSING");
  const scopes = new Set(input.scopes);
  const hasScopes = (filter: string[] = []) => filter.every((scope) => scopes.has(scope));
  if (!hasScopes(cap.requiredScopes)) return result("deny", "REQUIRED_SCOPE_MISSING");
  if (!isText(input.actorBotId)) return result("deny", "ACTOR_REQUIRED");

  let deny: PolicyRule | undefined;
  let rule: PolicyRule | undefined;
  for (const candidate of input.rules) {
    if (candidate.enabled !== true) continue;
    evaluatedRulesCount++;
    if (!matches(candidate.capabilityPattern, cap.id) || !hasScopes(candidate.scopeFilter)) continue;
    if (!Number.isSafeInteger(candidate.priority) || !isPolicyEffect(candidate.effect)) return result("deny", "INVALID_POLICY_RULE");
    if (candidate.effect === "deny") {
      if (better(candidate, deny, cap.id)) deny = candidate;
    } else if (better(candidate, rule, cap.id)) rule = candidate;
  }
  // Only a higher priority positive *rule* can supersede a deny, not a grant alone.
  if (deny && (!rule || deny.priority >= rule.priority)) return result("deny", "EXPLICIT_DENY_RULE", deny);

  let grantPriority = -Infinity;
  for (const grant of input.grants ?? []) {
    if ((grant.enabled !== undefined && grant.enabled !== true)
      || (grant.actorBotId !== undefined && grant.actorBotId !== input.actorBotId)
      || (grant.onBehalfOf !== undefined && grant.onBehalfOf !== input.onBehalfOf)
      || (grant.sessionUid !== undefined && grant.sessionUid !== input.sessionUid)
      || (grant.argsSha256 !== undefined && grant.argsSha256 !== input.argsSha256)
      || (grant.expiresAtMs !== undefined && !(Number.isFinite(grant.expiresAtMs) && input.nowMs < grant.expiresAtMs))
      || !hasScopes(grant.scopeFilter)) continue;
    const covers = grant.capabilityId !== undefined ? grant.capabilityId === cap.id
      : isCapabilityPattern(grant.capabilityPattern) && matches(grant.capabilityPattern, cap.id);
    const priority = grant.priority ?? 0;
    if (covers && Number.isSafeInteger(priority)) grantPriority = Math.max(grantPriority, priority);
  }
  // A grant is positive only. At equal priority retain the explicit rule (including its ticket gate).
  const granted = grantPriority > (rule?.priority ?? -Infinity);
  if (granted) rule = undefined;
  const effect = granted ? "allow" : rule?.effect ?? cap.defaultPolicy;
  const highImpact = cap.sideEffect === "external_irreversible" || cap.sideEffect === "privileged";
  const l2 = highImpact || cap.riskLevel === "L2";
  const authorized = effect === "allow" || effect === "require_approval";
  if (highImpact || (authorized && (l2 || effect === "require_approval" || rule?.requireTicket === true))) {
    if (!isText(input.ticketId)) {
      return result("require_approval", l2 ? "L2_HUMAN_APPROVAL_REQUIRED" : "APPROVAL_REQUIRED", rule);
    }
    if (input.ticketProof?.valid !== true) return result("require_approval", "TICKET_INVALID_OR_MISMATCH", rule);
    if (authorized) return result("allow", "APPROVED_BY_VERIFIED_TICKET", rule);
  }
  if (effect !== "allow") return result("deny", "DEFAULT_DENY");
  if (granted) return result("allow", "GRANT_MATCHED");
  return result("allow", rule ? "ALLOW_RULE_MATCHED" : "DEFAULT_ALLOW", rule);
}
