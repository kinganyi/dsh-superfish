/**
 * P3 real read-only tool carrier — L3 limited read-only gray-rollout gate.
 *
 * HOST-ONLY helpers over the existing trusted `CarrierAdminService`: they never
 * read model text, never issue a token directly, and add no HTTP route, UI,
 * host wiring or database schema.
 *
 * The L3 gate (BILATERAL-DEVELOPMENT-PLAN §5.1) is the first permitted exposure
 * of the real read-only slice:
 *   - only `system.health` and an explicitly chosen single-project summary;
 *   - observation window at least 72 h and at least 50 successful calls;
 *   - at most 100 tool calls per UTC day (success + error, policy denials are
 *     not tool calls and do not count);
 *   - non-policy-denied failure rate < 2% (error / (success + error));
 *   - 3 consecutive errors pause the rollout;
 *   - any unauthorized success or audit-sequence gap pauses/aborts it.
 *
 * These gates are evaluated from the append-only `sf_tool_carrier_audit`
 * ledger, which is the only durable record of what the carrier executed. They
 * are advisory-by-construction helpers for a trusted host operator; the module
 * is NOT wired into `index.ts`, any route, or a scheduler. A future host must
 * still call `evaluateGrayGate()` before each invocation and call `stopAll()`
 * on a non-observing verdict.
 */
import type { BotDetailView } from "../domain/bots-functions.ts";
import type { ToolCarrierAuditRecord } from "../storage/tool-carrier-store.ts";
import {
  CARRIER_SCOPE_PROJECT_READ,
  CARRIER_SCOPE_SYSTEM_READ,
  CARRIER_TOOL_PROJECT_SUMMARY,
  CARRIER_TOOL_SYSTEM_HEALTH,
} from "./tool-carrier-bridge.ts";
import type { CarrierAdminService } from "./carrier-admin.ts";

// ---------------------------------------------------------------------------
// L3 policy constants (frozen; the numbers are the plan's suggested first期)
// ---------------------------------------------------------------------------

export const P3_REAL_CARRIER_GRAY_POLICY = Object.freeze({
  /** At least 72 hours from the observation start. */
  observationWindowMs: 72 * 60 * 60 * 1000,
  /** At least 50 successful calls observed. */
  minSuccessCalls: 50,
  /** At most 100 counted tool calls in one UTC day. */
  dailyToolCallLimit: 100,
  /** Non-policy-denied failure rate must stay strictly below 2%. */
  maxNonPolicyFailureRate: 0.02,
  /** Three consecutive errors pause the rollout. */
  consecutiveErrorLimit: 3,
});

/** Read-only capabilities that may be exposed in the L3 slice (nothing else). */
export const P3_REAL_CARRIER_TOOL_SCOPES: Readonly<Record<string, string>> = Object.freeze({
  [CARRIER_TOOL_SYSTEM_HEALTH]: CARRIER_SCOPE_SYSTEM_READ,
  [CARRIER_TOOL_PROJECT_SUMMARY]: CARRIER_SCOPE_PROJECT_READ,
});

// ---------------------------------------------------------------------------
// Carrier purity: a tool carrier is a pinned-style permission actor, NOT a
// second Companion: no project role, no persona, no memory scope, no function,
// no prompt, never flagship.
// ---------------------------------------------------------------------------

export type CarrierPurityViolation =
  | "NOT_TOOL_CARRIER"
  | "IS_FLAGSHIP"
  | "ROLE_KEY_PRESENT"
  | "PERSONA_REF_PRESENT"
  | "MEMORY_SCOPE_PRESENT"
  | "FUNCTIONS_MOUNTED"
  | "SCOPE_NOT_ORG_DEFAULT"
  | "STATUS_NOT_ACTIVE"
  | "PROMPT_PRESENT"
  | "NO_VERSION";

/**
 * Default-deny checklist for "无项目、无人格、无记忆" after `provision()`.
 * `CarrierAdminService.provision()` is the only sanctioned creation path: it
 * passes only name/kind/scopeKind/scopeId to the official `engine.createBot`.
 * This helper re-reads the created BotDetailView and records any drift rather
 * than trusting what was requested.
 */
export function carrierPurityViolations(bot: BotDetailView): readonly CarrierPurityViolation[] {
  const out: CarrierPurityViolation[] = [];
  if (bot.kind !== "tool_carrier") out.push("NOT_TOOL_CARRIER");
  if (bot.isFlagship) out.push("IS_FLAGSHIP");
  if (bot.roleKey !== null) out.push("ROLE_KEY_PRESENT");
  if (bot.personaRef !== null) out.push("PERSONA_REF_PRESENT");
  if (bot.memoryScope !== null) out.push("MEMORY_SCOPE_PRESENT");
  if (bot.mountedFunctions.length !== 0) out.push("FUNCTIONS_MOUNTED");
  if (bot.scopeKind !== "org" || bot.scopeId !== "org:default") out.push("SCOPE_NOT_ORG_DEFAULT");
  if (bot.status !== "active") out.push("STATUS_NOT_ACTIVE");
  if (bot.currentVersion === null) {
    out.push("NO_VERSION");
  } else {
    if (
      bot.currentVersion.promptDocId !== null
      || bot.currentVersion.promptText !== ""
      || bot.currentVersion.whenText !== ""
      || bot.currentVersion.expectedText !== ""
      || bot.currentVersion.avoidText !== ""
    ) {
      out.push("PROMPT_PRESENT");
    }
  }
  return out;
}

export function isCarrierPurityClean(bot: BotDetailView): boolean {
  return carrierPurityViolations(bot).length === 0;
}

// ---------------------------------------------------------------------------
// Grant helpers: latest revision per grantId is the only authoritative row.
// ---------------------------------------------------------------------------

type AdminGrantView = ReturnType<CarrierAdminService["status"]>["grants"][number];

/**
 * Return each grant's newest revision once (listGrants returns every version,
 * including revoked history). Order: oldest first as returned by status().
 */
export function latestGrantRevisions(
  grants: readonly AdminGrantView[],
): AdminGrantView[] {
  const latest = new Map<string, AdminGrantView>();
  for (const row of grants) {
    const cur = latest.get(row.grantId);
    if (cur === undefined || row.version > cur.version) latest.set(row.grantId, row);
  }
  return [...latest.values()];
}

/** Grants whose latest revision is neither revoked nor expired at `now`. */
export function activeGrantRevisions(
  grants: readonly AdminGrantView[],
  now: number,
): AdminGrantView[] {
  return latestGrantRevisions(grants).filter((row) => row.revokedAt === null && row.expiresAt > now);
}

/**
 * "Stop new calls" for the L3 slice: revoke every latest grant revision that
 * is still active. It never deletes or edits an audit row, and never touches
 * the carrier BOT itself (a carrier has no delete API by design).
 */
export function revokeAllActiveGrants(
  admin: Pick<CarrierAdminService, "status" | "revoke">,
  now: number,
): { readonly revoked: number; readonly grantIds: readonly string[] } {
  const active = activeGrantRevisions(admin.status().grants, now);
  const grantIds: string[] = [];
  for (const row of active) {
    admin.revoke({ grantId: row.grantId, version: row.version });
    grantIds.push(row.grantId);
  }
  return Object.freeze({ revoked: grantIds.length, grantIds: Object.freeze(grantIds) });
}

// ---------------------------------------------------------------------------
// L3 gray gate: pure evaluation over sf_tool_carrier_audit rows.
// ---------------------------------------------------------------------------

export type GrayGateState = "observing" | "ready" | "paused";

export interface GrayGateAuditRow {
  readonly seq: number;
  readonly tool: string;
  readonly toolKind: string | null;
  readonly scope: readonly string[];
  readonly decision: "success" | "denied" | "confirmation_required" | "error";
  readonly code: string;
  readonly occurredAt: string;
}

export interface GrayGateInput {
  /** Host clock (ms since epoch) — same clock the CarrierAdminService uses. */
  readonly now: number;
  /** When the operator started the observation window (ms since epoch). */
  readonly observationStartedAt: number;
  /** The whole append-only audit ledger from seq 1 (store.listAudit order is ok). */
  readonly audit: readonly GrayGateAuditRow[];
}

export interface GrayGateCounts {
  readonly total: number;
  readonly success: number;
  readonly error: number;
  readonly denied: number;
  readonly todayCalls: number;
  readonly consecutiveErrors: number;
  readonly nonPolicyFailureRate: number | null;
  readonly observationElapsedMs: number;
}

export interface GrayGateVerdict {
  readonly state: GrayGateState;
  /** Stable machine codes; non-empty exactly when state = "paused" or "observing". */
  readonly reasons: readonly string[];
  readonly counts: GrayGateCounts;
}

/** Convert a persisted store audit row to the narrow gate input shape. */
export function toGrayGateAuditRow(row: ToolCarrierAuditRecord): GrayGateAuditRow {
  return Object.freeze({
    seq: row.seq,
    tool: row.tool,
    toolKind: row.toolKind,
    scope: Object.freeze([...row.scope]),
    decision: row.decision,
    code: row.code,
    occurredAt: row.occurredAt,
  });
}

function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * Evaluate the L3 gate. Paused beats ready beats observing.
 *
 * `denied` rows are policy refusals with zero execution: they do not count as
 * a tool call, not as an error, and they do not break a run of consecutive
 * errors (they are skipped when looking at the trailing execution outcome).
 */
export function evaluateGrayGate(input: GrayGateInput): GrayGateVerdict {
  const { now, observationStartedAt } = input;
  const audit = [...input.audit].sort((a, b) => a.seq - b.seq);
  const reasons = new Set<string>();

  if (!Number.isFinite(now) || !Number.isFinite(observationStartedAt)) {
    return Object.freeze({
      state: "paused" as const,
      reasons: Object.freeze(["INVALID_CLOCK"]),
      counts: Object.freeze({
        total: audit.length, success: 0, error: 0, denied: 0, todayCalls: 0,
        consecutiveErrors: 0, nonPolicyFailureRate: null, observationElapsedMs: 0,
      }),
    });
  }

  let success = 0;
  let error = 0;
  let denied = 0;
  let todayCalls = 0;
  const today = utcDay(now);
  const allowedScope = P3_REAL_CARRIER_TOOL_SCOPES;
  let prevSeq: number | null = null;

  for (const row of audit) {
    if (prevSeq !== null && row.seq <= prevSeq) reasons.add("AUDIT_GAP");
    else if (prevSeq !== null && row.seq !== prevSeq + 1) reasons.add("AUDIT_GAP");
    prevSeq = row.seq;
    if (Number.isNaN(Date.parse(row.occurredAt))) reasons.add("AUDIT_TIME_INVALID");

    if (row.decision === "success") {
      success += 1;
      const expected = allowedScope[row.tool];
      if (expected === undefined) reasons.add("UNAUTHORIZED_TOOL_SUCCESS");
      else if (row.toolKind !== "read") reasons.add("NON_READ_SUCCESS");
      else if (!row.scope.includes(expected)) reasons.add("SCOPE_VIOLATION");
    } else if (row.decision === "error") {
      error += 1;
    } else if (row.decision === "denied") {
      denied += 1;
    } else {
      reasons.add("UNEXPECTED_CONFIRMATION_REQUIRED");
    }

    if ((row.decision === "success" || row.decision === "error") && row.occurredAt.slice(0, 10) === today) {
      todayCalls += 1;
    }
  }

  let consecutiveErrors = 0;
  for (let i = audit.length - 1; i >= 0; i -= 1) {
    const decision = audit[i]!.decision;
    if (decision === "denied") continue;
    if (decision === "error") consecutiveErrors += 1;
    else break;
  }

  const attempts = success + error;
  const nonPolicyFailureRate = attempts === 0 ? null : error / attempts;
  const observationElapsedMs = now - observationStartedAt;

  if (observationElapsedMs < 0) reasons.add("INVALID_OBSERVATION_WINDOW");
  if (consecutiveErrors >= P3_REAL_CARRIER_GRAY_POLICY.consecutiveErrorLimit) reasons.add("CONSECUTIVE_ERRORS");
  if (todayCalls >= P3_REAL_CARRIER_GRAY_POLICY.dailyToolCallLimit) reasons.add("DAILY_LIMIT_REACHED");
  if (nonPolicyFailureRate !== null && nonPolicyFailureRate >= P3_REAL_CARRIER_GRAY_POLICY.maxNonPolicyFailureRate) {
    reasons.add("FAILURE_RATE_EXCEEDED");
  }

  const counts: GrayGateCounts = Object.freeze({
    total: audit.length,
    success,
    error,
    denied,
    todayCalls,
    consecutiveErrors,
    nonPolicyFailureRate,
    observationElapsedMs,
  });

  if (reasons.size > 0) return Object.freeze({ state: "paused" as const, reasons: Object.freeze([...reasons]), counts });

  if (observationElapsedMs < P3_REAL_CARRIER_GRAY_POLICY.observationWindowMs) reasons.add("OBSERVATION_TIME_SHORT");
  if (success < P3_REAL_CARRIER_GRAY_POLICY.minSuccessCalls) reasons.add("SUCCESS_CALLS_SHORT");
  if (reasons.size > 0) return Object.freeze({ state: "observing" as const, reasons: Object.freeze([...reasons]), counts });
  return Object.freeze({ state: "ready" as const, reasons: Object.freeze([]), counts });
}

/**
 * The fixed allowlist duplicated as a runtime guard for a future host. Error
 * message is a stable code (never interpolates model text).
 */
export function assertGrayAllowedTool(tool: string): void {
  if (!Object.hasOwn(P3_REAL_CARRIER_TOOL_SCOPES, tool)) {
    throw new Error("P3_GRAY_TOOL_NOT_ALLOWED");
  }
}
