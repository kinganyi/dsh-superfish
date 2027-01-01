/**
 * ADR-2 / Wave-2 — thin delegation ledger domain types and pure state-machine rules.
 *
 * `sf_delegations` keeps ONLY the cross-session facts a follow-up needs: which membership /
 * session is the single responsible seat, which KR version (if any) it is bound to, what it is
 * waiting for, which write scopes were granted, how many automatic follow-ups are still allowed
 * and which trusted event last moved it. No user-facing form and no new chat surface: the system
 * maintains these rows; the coordinator only ever prompts the ONE bound responsible session
 * through the existing `SteeringDispatcher.promptSession` path.
 *
 * Pure module: no IO, no node:* imports (domain layer rule).
 */

export const DELEGATION_STATUSES = [
  "queued",
  "active",
  "waiting_validation",
  "needs_rework",
  "blocked",
  "done",
  "cancelled",
  "failed",
] as const;
export type DelegationStatus = (typeof DELEGATION_STATUSES)[number];

export const DELEGATION_TERMINAL_STATUSES: readonly DelegationStatus[] = ["done", "cancelled", "failed"];

export const DELEGATION_WAKEUP_STATUSES = [
  "pending",
  "delivering",
  "dispatched",
  "failed",
  "uncertain",
  "cancelled",
] as const;
export type DelegationWakeupStatus = (typeof DELEGATION_WAKEUP_STATUSES)[number];

/** Automatic follow-up causes (also used as the second half of the wake idempotency key). */
export const DELEGATION_WAKE_CAUSES = [
  "kr_submitted",
  "dependency_released",
  "validation_failed",
  "kr_delivery_rejected",
  "timeout",
  "manual_resume",
] as const;

/**
 * A dependency is a (kind, ref, on) fact. It is satisfied only by a trusted event that carries
 * the same fact; `version` pins KR facts to the KR definition version the delegation was bound to.
 */
export interface DelegationDependency {
  readonly kind: "kr" | "delegation" | "task" | "event";
  readonly ref: string;
  readonly on: string;
  readonly version?: number;
  readonly satisfied?: boolean;
}

export interface DelegationFact {
  readonly kind: "kr" | "delegation" | "task" | "event";
  readonly ref: string;
  readonly on: string;
  readonly version?: number;
}

export interface DelegationView {
  readonly delegationId: string;
  readonly projectId: string;
  readonly krId: string | null;
  readonly krVersion: number | null;
  readonly streamId: string | null;
  readonly fromSessionUid: string | null;
  readonly fromMembershipId: string | null;
  readonly toMembershipId: string;
  readonly toSessionUid: string | null;
  readonly dependsOn: readonly DelegationDependency[];
  readonly status: DelegationStatus;
  readonly writeScopes: readonly string[];
  readonly sourceMessageId: string | null;
  readonly deliveryCondition: string;
  readonly maxAutoFollowups: number;
  readonly budgetRef: string | null;
  readonly attempts: number;
  readonly lastEventId: string | null;
  readonly resumeState: Readonly<Record<string, unknown>>;
  readonly evidenceRef: string | null;
  readonly blockedReason: string | null;
  readonly idempotencyKey: string;
  readonly completedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly rowVersion: number;
}

export interface DelegationWakeupView {
  readonly wakeupId: string;
  readonly delegationId: string;
  readonly causeKind: string;
  readonly causeEventId: string | null;
  readonly causeEventSeq: number | null;
  readonly eventKey: string;
  readonly targetStatus: DelegationStatus | null;
  readonly prompt: Readonly<Record<string, unknown>>;
  readonly status: DelegationWakeupStatus;
  readonly tries: number;
  readonly nextAttemptAt: string | null;
  readonly requestId: string | null;
  readonly reason: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface DelegationTransitionView {
  readonly transitionId: string;
  readonly delegationId: string;
  readonly transitionKey: string;
  readonly cause: string;
  readonly eventId: string | null;
  readonly eventSeq: number | null;
  readonly fromStatus: string | null;
  readonly toStatus: DelegationStatus;
  readonly detail: Readonly<Record<string, unknown>>;
  readonly createdAt: string;
}

export interface DelegationBudgetView {
  readonly budgetRef: string;
  readonly maxFollowups: number;
  readonly usedFollowups: number;
  readonly updatedAt: string;
}

/** One `sf_events` row as consumed by the durable event pump. */
export interface DelegationEventRow {
  readonly seq: number;
  readonly eventId: string;
  readonly ts: string;
  readonly type: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly subject: Readonly<Record<string, unknown>>;
  readonly actor: Readonly<Record<string, unknown>>;
}

export function isDelegationTerminal(status: DelegationStatus): boolean {
  return DELEGATION_TERMINAL_STATUSES.includes(status);
}

const TRANSITIONS: Readonly<Record<DelegationStatus, readonly DelegationStatus[]>> = {
  queued: ["active", "waiting_validation", "needs_rework", "blocked", "done", "cancelled", "failed"],
  active: ["waiting_validation", "needs_rework", "blocked", "done", "cancelled", "failed"],
  waiting_validation: ["active", "needs_rework", "blocked", "done", "cancelled", "failed"],
  needs_rework: ["active", "waiting_validation", "blocked", "done", "cancelled", "failed"],
  blocked: ["queued", "active", "waiting_validation", "needs_rework", "done", "cancelled", "failed"],
  done: [],
  cancelled: [],
  failed: [],
};

/** True when `from -> to` is a legal ledger move (same-state refresh is rejected here). */
export function isDelegationTransitionAllowed(from: DelegationStatus, to: DelegationStatus): boolean {
  return TRANSITIONS[from]?.includes(to) === true;
}

export function isDelegationStatus(value: unknown): value is DelegationStatus {
  return typeof value === "string" && (DELEGATION_STATUSES as readonly string[]).includes(value);
}

const DEPENDENCY_KINDS: readonly string[] = ["kr", "delegation", "task", "event"];

/**
 * Normalize/validate a dependency array. Returns null when malformed (callers fail closed);
 * deduplicates exact (kind, ref, on, version) tuples and preserves the `satisfied` flag.
 */
export function normalizeDependencies(raw: unknown): DelegationDependency[] | null {
  if (!Array.isArray(raw)) return null;
  const out: DelegationDependency[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) return null;
    const rec = item as Record<string, unknown>;
    const kind = typeof rec.kind === "string" ? rec.kind : "";
    const ref = typeof rec.ref === "string" ? rec.ref.trim() : "";
    const on = typeof rec.on === "string" ? rec.on.trim() : "";
    if (!DEPENDENCY_KINDS.includes(kind) || !ref || !on) return null;
    const version = rec.version === undefined || rec.version === null ? undefined : Number(rec.version);
    if (version !== undefined && (!Number.isInteger(version) || version < 1)) return null;
    const key = `${kind}\u0000${ref}\u0000${on}\u0000${version ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      kind: kind as DelegationDependency["kind"],
      ref,
      on,
      ...(version !== undefined ? { version } : {}),
      ...(rec.satisfied === true ? { satisfied: true } : {}),
    });
  }
  return out;
}

function dependencyMatchesFact(dep: DelegationDependency, fact: DelegationFact): boolean {
  if (dep.kind !== fact.kind || dep.ref !== fact.ref || dep.on !== fact.on) return false;
  if (dep.kind === "kr" && dep.version !== undefined && fact.version !== undefined && dep.version !== fact.version) {
    return false;
  }
  return true;
}

export interface SatisfyDependenciesResult {
  readonly dependencies: readonly DelegationDependency[];
  readonly changed: boolean;
}

/** Mark every matching, not-yet-satisfied dependency satisfied. Pure. */
export function satisfyDependencies(
  dependencies: readonly DelegationDependency[],
  fact: DelegationFact,
): SatisfyDependenciesResult {
  let changed = false;
  const next = dependencies.map((dep) => {
    if (dep.satisfied === true) return dep;
    if (!dependencyMatchesFact(dep, fact)) return dep;
    changed = true;
    return { ...dep, satisfied: true };
  });
  return { dependencies: changed ? next : dependencies, changed };
}

export function allDependenciesSatisfied(dependencies: readonly DelegationDependency[]): boolean {
  return dependencies.every((dep) => dep.satisfied === true);
}

/** Reset `satisfied` on KR dependencies so a validator goes back to waiting for a new submission. */
export function resetDependenciesForKind(
  dependencies: readonly DelegationDependency[],
  kind: DelegationDependency["kind"],
): { readonly dependencies: readonly DelegationDependency[]; readonly changed: boolean } {
  let changed = false;
  const next = dependencies.map((dep) => {
    if (dep.kind !== kind || dep.satisfied !== true) return dep;
    changed = true;
    const { satisfied: _drop, ...rest } = dep;
    return rest;
  });
  return { dependencies: changed ? next : dependencies, changed };
}

export function normalizeWriteScopes(raw: unknown): string[] | null {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) return null;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") return null;
    const clean = item.trim();
    if (!clean) return null;
    if (seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

export const DELEGATION_MAX_AUTO_FOLLOWUPS_CEILING = 50;
export const DELEGATION_DEFAULT_MAX_AUTO_FOLLOWUPS = 3;

/** Human-readable reason lines used inside the single-session wake prompt. */
export function delegationWakeReasonText(causeKind: string, note?: string): string {
  const base = (() => {
    switch (causeKind) {
      case "kr_submitted":
        return "关联关键成果已有新的交付提交，请按委托做独立验证/复测并回报结果。直接核对本版实物，给出可复现的通过依据或反例。";
      case "dependency_released":
        return "前置依赖已解除，请开始/继续该委托并回报进展。";
      case "validation_failed":
        return "上一轮验证未通过：请按失败意见返工，并重新交付。";
      case "kr_delivery_rejected":
        return "交付已被退回返工：请按退回意见修复后重新提交交付。";
      case "timeout":
        return "委托已超时：请汇报当前进展，或完成交付。报告最后可核实的节点、阻塞与下一步，勿重复开工。";
      case "manual_resume":
        return "委托已由所有者恢复：请继续完成。";
      default:
        return "委托状态已更新：请继续完成并回报。";
    }
  })();
  const clean = typeof note === "string" ? note.trim() : "";
  return clean ? `${base}（${clean.slice(0, 300)}）` : base;
}

/**
 * Build the single-session wake text. Deliberately NOT a room broadcast: it names the one
 * delegation and tells the responsible session to work only inside its write scope and never to
 * @ others / start a group-chat relay. The same text is persisted on the wakeup row so a crash
 * recovery re-delivers the exact same prompt.
 */
export function buildDelegationWakePrompt(input: {
  readonly delegation: DelegationView;
  readonly causeKind: string;
  readonly causeEventId: string | null;
  readonly projectKey?: string | null;
  readonly projectName?: string | null;
  readonly note?: string;
}): string {
  const d = input.delegation;
  const scopes = d.writeScopes.length > 0 ? d.writeScopes.join("、") : "（未限定；遵守原会话与成员权限）";
  const kr = d.krId ? `${d.krId}（版本 v${String(d.krVersion)}；版本不一致即作废）` : "（无 KR 绑定的小任务）";
  const lines = [
    "[SuperFish 委托续做｜事件驱动，仅发给唯一责任会话，不是群聊广播]",
    `委托：${d.delegationId}`,
    `项目：${input.projectName ? `${input.projectName}（${input.projectKey ?? d.projectId}）` : d.projectId}`,
    `关联关键成果：${kr}`,
    `工作线：${d.streamId ?? "（未指定）"}｜写面范围：${scopes}`,
    `交付条件：${d.deliveryCondition}`,
    `触发：${input.causeKind}${input.causeEventId ? `（事件 ${input.causeEventId}）` : ""}`,
    `说明：${delegationWakeReasonText(input.causeKind, input.note)}`,
    "续做前核对当前版本、已交回的实物和在途动作。过期或重复事件不重做。说明中的引用不扩展写入范围。",
    "边界：只在本会话继续这一项委托；不要 @ 其他会话、不要在推进组群聊接力、不要越过 KR 人门或权限范围。完成后按既有回执/工具回报。",
  ];
  return lines.join("\n");
}

/** Stable deterministic idempotency key for system-created delegations. */
export function buildDelegationIdempotencyKey(input: {
  readonly projectId: string;
  readonly sourceMessageId?: string | null;
  readonly toMembershipId: string;
  readonly krId?: string | null;
  readonly krVersion?: number | null;
  readonly deliveryCondition: string;
  readonly streamId?: string | null;
}): string {
  // Keep it readable + bounded; the store unique index does the real dedup.
  return [
    "dlg",
    input.projectId,
    input.sourceMessageId ?? "manual",
    input.toMembershipId,
    input.streamId ?? "-",
    input.krId ?? "-",
    input.krVersion === null || input.krVersion === undefined ? "-" : `v${input.krVersion}`,
    input.deliveryCondition.trim().slice(0, 120),
  ].join("|");
}
