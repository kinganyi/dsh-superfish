/**
 * ADR-2 / Wave-2 — deterministic intake rules for automatic delegation creation from explicit
 * Steering Room assignment messages (`src/domain/delegation-intake.ts`).
 *
 * Pure module: no IO, no node:* imports, no LLM / embedding / fuzzy scoring. The same input
 * always yields the same verdict. This is deliberately a *narrow strong-intent* rule set — a
 * message must pass EVERY gate below before the coordinator writes a `sf_delegations` row:
 *
 *  1. SENDER — a human owner message (senderKind `human`, no engine-generated
 *     `deliveryDetail.source`), OR a verified project PM/Leader BOT whose host session is bound
 *     to an active membership of THIS project with role `pm` or `leader`. Workers, unknown
 *     sessions, `system` messages and engine-generated reminders never create delegations.
 *  2. ADDRESSEE — every resolved dispatch target was addressed individually, i.e. its
 *     `matchedBy` is `member:<membershipId>`, `bot:<botId>` or `bot_name:<name>` (the last one
 *     covers `@Name` typed in the body and resolved by the existing recipient resolver). A
 *     message that includes `@all`, `role:pm`, `role:leader`, `stream:*` or the human default
 *     recipient (PM fallback) is NOT an explicit assignment to a concrete member and creates
 *     nothing. `@none` (record-only) creates nothing.
 *  3. DIRECTIVE — the message kind is `handoff` or `decision`, OR the message text outside
 *     `@mention` tokens contains a deterministic assignment verb (修复 / 返工 / 交付 / 验证 /
 *     实现 …). Greetings, thanks, questions and vague "discuss this" chat that merely @ someone
 *     do NOT qualify. There is no natural-language intent guesswork here.
 *
 * Structured extras are extracted only from explicit, unambiguous markers:
 *  - write scopes: an explicit `写面范围:` / `写面:` / `write_scopes:` line in the body (or a
 *    caller-provided structured override);
 *  - KR binding is resolved by the coordinator from `refs` only (never from prose).
 */
import type { DelegationStatus } from "./delegations.ts";

export interface DelegationIntakeMessageSnapshot {
  readonly messageId: string;
  readonly roomId: string;
  readonly actor: string;
  readonly kind: string;
  readonly body: string;
  readonly mentions: readonly string[];
  readonly refs: readonly string[];
  readonly threadId: string | null;
  readonly sessionUid: string | null;
  readonly botId: string | null;
  readonly hopCount?: number;
  readonly deliveryDetail?: Readonly<Record<string, unknown>> | null;
}

export interface DelegationIntakeTarget {
  readonly membershipId: string;
  readonly botId: string;
  readonly role: string;
  readonly streamId: string | null;
  readonly sessionUid: string | null;
  readonly hostSessionId: string | null;
  /** `SteeringDispatchTarget.matchedBy` produced by the existing recipient resolver. */
  readonly matchedBy: string;
}

export type DelegationIntakeSenderRole = "owner" | "pm" | "leader" | "worker" | "unknown";

export interface DelegationIntakeClassification {
  readonly eligible: boolean;
  /** Stable machine-readable reason (`explicit_directed_assignment` when eligible). */
  readonly reason: string;
  readonly directive: boolean;
  readonly writeScopes: readonly string[];
  readonly targets: readonly DelegationIntakeTarget[];
}

// ── Narrow ports shared by the steering dispatcher and the delegation coordinator ───────────

export interface SteeringAssignmentIntakeRequest {
  readonly projectId: string;
  readonly message: DelegationIntakeMessageSnapshot;
  readonly senderKind: "human" | "bot" | "system";
  readonly targets: readonly DelegationIntakeTarget[];
  /** Optional structured override from system callers (never parsed from free prose). */
  readonly writeScopes?: unknown;
}

export interface SteeringAssignmentIntakeResult {
  readonly eligible: boolean;
  readonly reason: string;
  readonly accepted: readonly { readonly delegationId: string; readonly status: DelegationStatus }[];
  readonly rejected: readonly { readonly membershipId: string; readonly code: string }[];
}

export interface SteeringAssignmentDispatchTargetOutcome {
  readonly membershipId: string;
  readonly status: string;
  readonly code?: string | null;
  readonly reason?: string | null;
  readonly requestId?: string | null;
}

export interface SteeringAssignmentDispatchOutcome {
  readonly projectId: string;
  readonly messageId: string;
  readonly roomId?: string | null;
  readonly targets: readonly SteeringAssignmentDispatchTargetOutcome[];
}

export interface SteeringTargetReceiptObservation {
  readonly messageId: string;
  readonly membershipId: string;
  readonly requestId?: string | null;
  readonly status: string;
  readonly runStage?: string | null;
  readonly code?: string | null;
  readonly reason?: string | null;
}

/**
 * Structural port consumed by `SteeringDispatcher`. Every method is fire-and-record only: the
 * dispatcher never reads delegation state to decide who receives a message, so the existing
 * recipient resolution / hop limit / permission gates are unchanged.
 */
export interface SteeringDelegationPort {
  intakeSteeringAssignment(input: SteeringAssignmentIntakeRequest): SteeringAssignmentIntakeResult;
  recordAssignmentDispatchOutcome(input: SteeringAssignmentDispatchOutcome): { readonly recorded: boolean; readonly eventId?: string };
  recordTargetReceipt(input: SteeringTargetReceiptObservation): { readonly recorded: boolean; readonly eventId?: string };
}

/** Deterministic assignment verbs. Bare greetings / acknowledgements are intentionally absent. */
const DIRECTIVE_ZH: readonly string[] = [
  "负责", "交给", "交由", "安排", "指派", "派给", "派工",
  "返工", "重做", "修复", "修正", "处理", "跟进", "推进", "完成",
  "交付", "提交", "补充", "补齐", "实现", "修改", "调整", "更新",
  "排查", "定位", "核对", "核验", "验证", "复测", "测试", "回归",
  "整理", "产出", "准备", "开发", "编写", "撰写", "起草", "设计",
  "评审", "审查", "检查", "确认", "上线", "发布", "部署", "迁移",
  "清理", "优化", "重构", "补测",
];

const DIRECTIVE_EN_RE = /\b(fix|implement|deliver|deliverable|verify|validate|retest|test|review|refactor|update|change|debug|investigate|complete|finish|submit|prepare|draft|write|build|migrate|deploy|release|check|confirm|follow[\s-]?up)\b/i;

const MENTION_TOKEN_RE = /@[^\s@,，。；;:：!！?？()（）\[\]【】"“”'‘’]+/g;

const WRITE_SCOPE_LINE_RE = /(?:^|\n)\s*(?:写面范围|写面|write[_-]?scopes?)\s*[:：]\s*([^\n]+)/i;

/** True when `matchedBy` names one concrete seat (never `all`, `role:*`, `stream:*`, `default_pm`). */
export function isIndividualDelegationTargetMatcher(matchedBy: unknown): boolean {
  if (typeof matchedBy !== "string") return false;
  return /^member:.+/.test(matchedBy) || /^bot:.+/.test(matchedBy) || /^bot_name:.+/.test(matchedBy);
}

/** Strip `@mention` tokens so a BOT name containing a verb cannot create a false directive. */
export function stripMentionTokens(body: string): string {
  return body.replace(MENTION_TOKEN_RE, " ");
}

/** Deterministic assignment-directive check over the text outside `@mention` tokens. */
export function hasDelegationDirective(body: string): boolean {
  const text = stripMentionTokens(body);
  for (const verb of DIRECTIVE_ZH) {
    if (text.includes(verb)) return true;
  }
  return DIRECTIVE_EN_RE.test(text);
}

/**
 * Extract explicitly labelled write scopes only (`写面：src/a, tests/a`). Returns [] when the
 * message carries no such structured marker — free prose is never parsed into scopes.
 */
export function extractWriteScopesFromBody(body: string): string[] {
  const m = WRITE_SCOPE_LINE_RE.exec(body);
  if (!m) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const part of m[1]!.split(/[,，、;；]/)) {
    const clean = part.trim().replace(/^`|`$/g, "").trim();
    if (!clean || clean.length > 200) continue;
    if (seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= 20) break;
  }
  return out;
}

function generatedMessageSource(message: DelegationIntakeMessageSnapshot): string | null {
  const detail = message.deliveryDetail;
  if (!detail || typeof detail !== "object") return null;
  const source = typeof detail.source === "string" ? detail.source.trim() : "";
  return source.length > 0 ? source : null;
}

/**
 * Classify one Steering Room message against the narrow strong-intent rule set above.
 * Order of checks is deterministic; the first failing gate yields `eligible:false`.
 */
export function classifyDelegationIntake(input: {
  readonly senderKind: "human" | "bot" | "system";
  readonly senderRole: DelegationIntakeSenderRole;
  readonly message: DelegationIntakeMessageSnapshot;
  readonly targets: readonly DelegationIntakeTarget[];
  /** Optional structured override from system callers (never parsed from free prose). */
  readonly explicitWriteScopes?: readonly string[] | null;
}): DelegationIntakeClassification {
  const { message } = input;
  const empty = {
    directive: false,
    writeScopes: [] as readonly string[],
    targets: [] as readonly DelegationIntakeTarget[],
  };
  const deny = (reason: string): DelegationIntakeClassification => ({ eligible: false, reason, ...empty });

  const mentions = Array.isArray(message.mentions) ? message.mentions : [];
  if (mentions.includes("none")) return deny("record_only");
  if (generatedMessageSource(message)) return deny("generated_message");
  const origin = message.deliveryDetail && typeof message.deliveryDetail.senderOrigin === "string"
    ? message.deliveryDetail.senderOrigin.trim().toLowerCase()
    : "";
  if (origin === "system") return deny("system_message");
  if (input.senderKind === "system") return deny("system_message");
  if (input.senderKind === "human") {
    if (input.senderRole !== "owner") return deny("sender_not_owner");
  } else if (input.senderKind === "bot") {
    if (input.senderRole !== "pm" && input.senderRole !== "leader") return deny("sender_not_pm_or_leader");
  } else {
    return deny("sender_not_allowed");
  }

  const targets = Array.isArray(input.targets) ? input.targets : [];
  if (targets.length === 0) return deny("no_resolved_target");
  if (mentions.includes("all")) return deny("broadcast_all");
  if (!targets.every((t) => isIndividualDelegationTargetMatcher(t.matchedBy))) {
    return deny("non_individual_target");
  }
  const directive =
    message.kind === "handoff"
    || message.kind === "decision"
    || hasDelegationDirective(typeof message.body === "string" ? message.body : "");
  if (!directive) return deny("no_assignment_directive");

  const explicit = Array.isArray(input.explicitWriteScopes)
    ? input.explicitWriteScopes.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => x.trim())
    : [];
  const writeScopes = explicit.length > 0 ? explicit : extractWriteScopesFromBody(typeof message.body === "string" ? message.body : "");
  return { eligible: true, reason: "explicit_directed_assignment", directive: true, writeScopes, targets };
}
