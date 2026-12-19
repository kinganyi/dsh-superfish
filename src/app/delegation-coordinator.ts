/**
 * ADR-2 / Wave-2 — `DelegationCoordinator`: event-driven continuation of thin delegations.
 *
 * Contract (fail-closed by construction):
 *  - Reads the append-only `sf_events` stream from a durable cursor (`sf_delegation_state`).
 *    Only KR delivery / validation / dependency facts move a delegation; every transition and
 *    wake-up slot is keyed by (delegation, event, cause) so replay, duplicate delivery or a
 *    delayed event can never stack a second automatic follow-up.
 *  - A wake-up is first committed as a `pending` row in `sf_delegation_wakeups` (inside the same
 *    transaction that advanced the ledger) and only then delivered — `pending -> delivering ->
 *    dispatched`. A crash between admission and acknowledgement leaves `delivering`; the next
 *    boot marks it `uncertain` and blocks the delegation instead of re-delivering.
 *  - Delivery goes through ONE injected `promptSession` port (the host wires the existing
 *    `SteeringDispatcher.promptSession`), to the ONE host session bound to the delegation's
 *    `to_membership_id` at creation. There is no fan-out, no room broadcast, no fallback to
 *    another membership of the same BOT, no cross-project seat, and never a remote channel.
 *  - Before prompt admission the live state is re-checked: project not paused/archived, KR still
 *    exists at the bound version and an actionable lifecycle, membership still active in the
 *    same project/stream, session still bound & same bot & host `dsh` & not closed/lost; the
 *    per-delegation `max_auto_followups` cap and optional `sf_delegation_budgets` row must have
 *    room. Any violation blocks the delegation (`blocked_reason`) and never wakes anyone.
 *  - User "stop" (`cancelDelegation`) and KR human gates are untouched: only the human owner can
 *    accept/reject deliveries; this coordinator only reacts to the resulting events.
 */
import { nextId } from "../domain/ids.ts";
import { okResult, errResult, type DomainResult } from "../domain/types.ts";
import {
  DELEGATION_DEFAULT_MAX_AUTO_FOLLOWUPS,
  DELEGATION_MAX_AUTO_FOLLOWUPS_CEILING,
  allDependenciesSatisfied,
  buildDelegationIdempotencyKey,
  buildDelegationWakePrompt,
  isDelegationStatus,
  isDelegationTerminal,
  normalizeDependencies,
  normalizeWriteScopes,
  resetDependenciesForKind,
  satisfyDependencies,
  type DelegationDependency,
  type DelegationEventRow,
  type DelegationFact,
  type DelegationStatus,
  type DelegationView,
  type DelegationWakeupView,
} from "../domain/delegations.ts";
import {
  classifyDelegationIntake,
  type DelegationIntakeSenderRole,
  type DelegationIntakeTarget,
  type SteeringAssignmentDispatchOutcome,
  type SteeringAssignmentIntakeRequest,
  type SteeringAssignmentIntakeResult,
  type SteeringTargetReceiptObservation,
} from "../domain/delegation-intake.ts";
import type { M1DelegationsStore, DelegationWakeContext } from "../storage/m1-delegations-store.ts";

export interface DelegationPromptParams {
  readonly hostSessionId: string;
  readonly text: string;
  readonly requestId?: string;
  readonly mode?: "queue" | "steer";
}

export interface DelegationPromptResult {
  readonly ok: boolean;
  readonly status?: string;
  readonly code?: string;
  readonly reason?: string;
  readonly requestId?: string;
}

export interface DelegationEventAppendInput {
  readonly type: string;
  readonly actor: { readonly kind: string; readonly id: string };
  readonly subject: { readonly kind: string; readonly id: string };
  readonly payload: Readonly<Record<string, unknown>>;
  readonly refs: ReadonlyArray<{ readonly kind: string; readonly id: string }>;
  readonly traceId: string;
}

export interface DelegationCoordinatorLogger {
  info?(...args: unknown[]): void;
  warn?(...args: unknown[]): void;
}

export interface DelegationSettledInfo {
  readonly delegationId: string;
  readonly projectId: string;
  readonly botId: string | null;
  readonly cause: string;
  readonly executionId: string;
  readonly success: boolean;
}

export interface DelegationCoordinatorOptions {
  readonly store: M1DelegationsStore;
  readonly promptSession: (params: DelegationPromptParams) => Promise<DelegationPromptResult>;
  /** `storage.appendEvent` (hash-chained). Absent in pure unit rigs: audit events are skipped. */
  readonly appendEvent?: (input: DelegationEventAppendInput) => { readonly eventId: string; readonly seq?: number };
  /**
   * ADR-4: best-effort silent outcome sampling hook. Invoked AFTER the settlement transaction
   * commits, once per delegation that reaches `done`; a thrown error never affects the ledger.
   */
  readonly onDelegationSettled?: (info: DelegationSettledInfo) => void;
  readonly now?: () => string;
  readonly logger?: DelegationCoordinatorLogger | null;
  /** Master switch for automatic follow-up delivery (event consumption still advances). */
  readonly autoWakeEnabled?: boolean;
  /** Max prompt attempts per wake-up slot for retryable host failures. Default 3. */
  readonly maxDeliveryTries?: number;
  /** Linear retry backoff (ms * prior tries) for retryable host failures. Default 500. */
  readonly retryBackoffMs?: number;
  readonly maxEventsPerTick?: number;
  readonly maxWakeupsPerTick?: number;
  readonly maxRoundsPerTick?: number;
}

export interface CreateDelegationInput {
  readonly delegationId?: string;
  readonly projectId: string;
  readonly krId?: string | null;
  readonly krVersion?: number | null;
  readonly streamId?: string | null;
  readonly fromSessionUid?: string | null;
  readonly fromMembershipId?: string | null;
  readonly toMembershipId: string;
  readonly toSessionUid?: string | null;
  readonly dependsOn?: unknown;
  readonly writeScopes?: unknown;
  readonly sourceMessageId?: string | null;
  readonly deliveryCondition: string;
  readonly maxAutoFollowups?: number;
  readonly budgetRef?: string | null;
  readonly resumeState?: Readonly<Record<string, unknown>>;
  readonly idempotencyKey?: string;
}

export interface RecordValidationOutcomeInput {
  /** The reporting (validator) delegation. */
  readonly delegationId: string;
  readonly result: "passed" | "failed";
  readonly krId?: string | null;
  readonly deliveryId?: string | null;
  readonly targetDelegationId?: string | null;
  readonly note?: string;
  readonly actorId?: string;
  readonly actorKind?: "bot" | "plugin" | "human";
}

export interface DelegationTickResult {
  readonly eventsProcessed: number;
  readonly wakeupsCreated: number;
  readonly wakeupsDelivered: number;
  readonly wakeupsFailed: number;
  readonly blocked: number;
  readonly completed: number;
}

const EMPTY_TICK: DelegationTickResult = {
  eventsProcessed: 0,
  wakeupsCreated: 0,
  wakeupsDelivered: 0,
  wakeupsFailed: 0,
  blocked: 0,
  completed: 0,
};

const RETRYABLE_PROMPT_CODES: ReadonlySet<string> = new Set([
  "SESSION_CONTROLLER_UNAVAILABLE",
  "PROMPT_TIMEOUT",
  "MODEL_UNAVAILABLE",
  "PROMPT_FAILED",
  "PROMPT_REJECTED",
  "PROMPT_EXCEPTION",
]);

function asStr(v: unknown): string | null {
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : null;
}
function asNum(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

type WakeGate =
  | { readonly ok: true; readonly hostSessionId: string }
  | { readonly ok: false; readonly code: string; readonly retryable: boolean };

export class DelegationCoordinator {
  private readonly store: M1DelegationsStore;
  private readonly promptSession: DelegationCoordinatorOptions["promptSession"];
  private readonly appendEvent: DelegationCoordinatorOptions["appendEvent"];
  private readonly onDelegationSettled: DelegationCoordinatorOptions["onDelegationSettled"];
  private readonly nowFn: () => string;
  private readonly logger: DelegationCoordinatorLogger | null;
  private readonly autoWakeEnabled: boolean;
  private readonly maxDeliveryTries: number;
  private readonly retryBackoffMs: number;
  private readonly maxEventsPerTick: number;
  private readonly maxWakeupsPerTick: number;
  private readonly maxRoundsPerTick: number;
  /** Settlements committed in this tick, drained only after the event transaction commits. */
  private pendingSettlements: Array<{
    readonly delegationId: string;
    readonly projectId: string;
    readonly toMembershipId: string;
    readonly cause: string;
  }> = [];
  private booted = false;
  private disposed = false;
  private inFlight: Promise<DelegationTickResult> | null = null;
  private rerunRequested = false;
  private counters: {
    wakeupsCreated: number;
    wakeupsDelivered: number;
    wakeupsFailed: number;
    blocked: number;
    completed: number;
  } = { wakeupsCreated: 0, wakeupsDelivered: 0, wakeupsFailed: 0, blocked: 0, completed: 0 };

  constructor(options: DelegationCoordinatorOptions) {
    this.store = options.store;
    this.promptSession = options.promptSession;
    this.appendEvent = options.appendEvent;
    this.onDelegationSettled = options.onDelegationSettled;
    this.nowFn = options.now ?? (() => new Date().toISOString());
    this.logger = options.logger ?? null;
    this.autoWakeEnabled = options.autoWakeEnabled !== false;
    this.maxDeliveryTries = Math.max(1, Math.trunc(options.maxDeliveryTries ?? 3));
    this.retryBackoffMs = Math.max(0, Math.trunc(options.retryBackoffMs ?? 500));
    this.maxEventsPerTick = Math.max(1, Math.trunc(options.maxEventsPerTick ?? 200));
    this.maxWakeupsPerTick = Math.max(1, Math.trunc(options.maxWakeupsPerTick ?? 20));
    this.maxRoundsPerTick = Math.max(1, Math.trunc(options.maxRoundsPerTick ?? 5));
  }

  dispose(): void {
    this.disposed = true;
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  private nowIso(): string {
    return this.nowFn();
  }

  private warn(message: string): void {
    try {
      this.logger?.warn?.(`[dsh-superfish:delegation-coordinator] ${message}`);
    } catch {
      /* logging must never break coordination */
    }
  }

  private emitEvent(input: DelegationEventAppendInput): { readonly eventId: string; readonly seq?: number } | null {
    if (!this.appendEvent) return null;
    try {
      return this.appendEvent(input);
    } catch (err) {
      this.warn(`appendEvent(${input.type}) failed: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  // ── Public ledger API (no UI: called by system paths only) ────────────────────────────────

  getDelegation(delegationId: string): DomainResult<DelegationView> {
    const d = this.store.getDelegation(delegationId);
    return d ? okResult(d) : errResult("DELEGATION_NOT_FOUND", `未找到委托：${delegationId}`);
  }

  listDelegations(filter: Parameters<M1DelegationsStore["listDelegations"]>[0] = {}): DomainResult<readonly DelegationView[]> {
    return okResult(this.store.listDelegations(filter));
  }

  listWakeups(delegationId?: string): DomainResult<readonly DelegationWakeupView[]> {
    return okResult(this.store.listWakeups(delegationId));
  }

  listTransitions(delegationId: string): DomainResult<ReturnType<M1DelegationsStore["listTransitions"]>> {
    return okResult(this.store.listTransitions(delegationId));
  }

  /**
   * Create a delegation row (system-maintained; no user form). Fails closed on any missing /
   * cross-project binding: the target membership must be active in the same project and already
   * bound to a native session; a KR binding is pinned to the KR's current definition version.
   */
  createDelegation(input: CreateDelegationInput): DomainResult<DelegationView> {
    const now = this.nowIso();
    const projectId = asStr(input.projectId);
    if (!projectId) return errResult("INVALID_PROJECT", "缺少项目 ID");
    const project = this.store.getProjectState(projectId);
    if (!project) return errResult("PROJECT_NOT_FOUND", `未找到项目：${projectId}`);
    const toMembershipId = asStr(input.toMembershipId);
    if (!toMembershipId) return errResult("INVALID_MEMBERSHIP", "缺少责任成员席位");
    const membership = this.store.getMembershipState(toMembershipId);
    if (!membership) return errResult("MEMBERSHIP_NOT_FOUND", `未找到责任成员席位：${toMembershipId}`);
    if (membership.status !== "active") return errResult("MEMBERSHIP_NOT_ACTIVE", "责任成员席位已停用，不能建立委托");
    if (membership.projectId !== projectId) return errResult("MEMBERSHIP_PROJECT_MISMATCH", "责任成员席位不属于该项目");
    if (!membership.sessionUid) return errResult("NO_BOUND_SESSION", "责任成员席位尚未绑定会话，无法建立可唤醒的委托");
    const toSessionUid = asStr(input.toSessionUid);
    if (toSessionUid && toSessionUid !== membership.sessionUid) {
      return errResult("SESSION_MEMBERSHIP_MISMATCH", "来件 toSessionUid 与责任成员席位绑定会话不一致");
    }
    const session = this.store.getSessionState(membership.sessionUid);
    if (!session) return errResult("NO_BOUND_SESSION", "责任成员席位绑定的会话不存在");
    if (session.botId !== membership.botId) return errResult("SESSION_BOT_MISMATCH", "责任会话不属于该席位 BOT");
    if (session.host !== "dsh") return errResult("UNSUPPORTED_SESSION_HOST", "当前最小切片仅支持本机 dsh 会话");
    if (session.status === "closed" || session.status === "lost") {
      return errResult("RESPONSIBLE_SESSION_OFFLINE", "责任会话当前离线（已关闭/丢失），不能建立委托");
    }
    if (!asStr(session.hostSessionId)) return errResult("NO_BOUND_SESSION", "责任成员席位尚未绑定原生宿主会话");

    let streamId = asStr(input.streamId) ?? membership.streamId ?? null;
    if (streamId) {
      const streamProject = this.store.getStreamProjectId(streamId);
      if (!streamProject) return errResult("STREAM_NOT_FOUND", `未找到工作线：${streamId}`);
      if (streamProject !== projectId) return errResult("STREAM_PROJECT_MISMATCH", "工作线不属于该项目");
      if (membership.streamId && membership.streamId !== streamId) {
        return errResult("MEMBERSHIP_STREAM_MISMATCH", "责任成员席位不属于该工作线");
      }
    } else {
      streamId = null;
    }

    let krId = asStr(input.krId);
    let krVersion: number | null = null;
    if (krId) {
      const kr = this.store.getKrState(krId);
      if (!kr) return errResult("KR_NOT_FOUND", `未找到关键成果：${krId}`);
      if (kr.projectId !== projectId) return errResult("KR_PROJECT_MISMATCH", "关键成果不属于该项目");
      if (kr.lifecycle === "retired") return errResult("KR_RETIRED", "关键成果已退役，不能建立委托");
      if (kr.lifecycle === "achieved") return errResult("KR_ALREADY_ACHIEVED", "关键成果已达成，不能建立新的进行中委托");
      const requested = input.krVersion === undefined || input.krVersion === null ? null : Number(input.krVersion);
      if (requested !== null && requested !== kr.version) {
        return errResult("KR_VERSION_MISMATCH", `关键成果当前定义版本为 v${kr.version}，与来件 v${String(requested)} 不一致，拒绝绑定`);
      }
      krVersion = kr.version;
      if (kr.streamId && streamId && kr.streamId !== streamId) {
        return errResult("KR_STREAM_MISMATCH", "关键成果属于其他工作线");
      }
      if (!streamId && kr.streamId) streamId = kr.streamId;
    } else {
      krId = null;
      if (input.krVersion !== undefined && input.krVersion !== null) {
        return errResult("KR_VERSION_WITHOUT_KR", "未绑定关键成果时不能单独提供 krVersion");
      }
    }

    const fromMembershipId = asStr(input.fromMembershipId);
    if (fromMembershipId) {
      const from = this.store.getMembershipState(fromMembershipId);
      if (!from) return errResult("FROM_MEMBERSHIP_NOT_FOUND", `未找到委托发起席位：${fromMembershipId}`);
      if (from.projectId !== projectId) return errResult("FROM_MEMBERSHIP_PROJECT_MISMATCH", "委托发起席位不属于该项目");
    }
    const fromSessionUid = asStr(input.fromSessionUid);
    if (fromSessionUid) {
      const fs = this.store.getSessionState(fromSessionUid);
      if (!fs) return errResult("FROM_SESSION_NOT_FOUND", `未找到委托发起会话：${fromSessionUid}`);
    }
    const sourceMessageId = asStr(input.sourceMessageId);
    if (sourceMessageId) {
      const msg = this.store.getRoomMessageState(sourceMessageId);
      if (!msg) return errResult("SOURCE_MESSAGE_NOT_FOUND", `未找到来源推进组消息：${sourceMessageId}`);
      if (msg.projectId !== null && msg.projectId !== projectId) {
        return errResult("SOURCE_MESSAGE_PROJECT_MISMATCH", "来源消息的房间不属于该项目");
      }
    }

    const dependsOn = normalizeDependencies(input.dependsOn ?? []);
    if (dependsOn === null) return errResult("INVALID_DEPENDENCIES", "dependsOn 必须是 {kind,ref,on,version?} 数组");
    const normalizedDeps: DelegationDependency[] = [];
    for (const dep of dependsOn) {
      if (dep.kind === "kr") {
        const kr = this.store.getKrState(dep.ref);
        if (!kr) return errResult("DEPENDENCY_KR_NOT_FOUND", `依赖的关键成果不存在：${dep.ref}`);
        if (kr.projectId !== projectId) return errResult("DEPENDENCY_PROJECT_MISMATCH", `依赖的关键成果属于其他项目：${dep.ref}`);
        if (dep.version !== undefined && dep.version !== kr.version) {
          return errResult("DEPENDENCY_KR_VERSION_MISMATCH", `依赖的关键成果版本不一致：${dep.ref} v${String(dep.version)}`);
        }
        normalizedDeps.push(dep.version === undefined ? { ...dep, version: kr.version } : dep);
      } else if (dep.kind === "delegation") {
        const other = this.store.getDelegation(dep.ref);
        if (!other) return errResult("DEPENDENCY_DELEGATION_NOT_FOUND", `依赖的委托不存在：${dep.ref}`);
        if (other.projectId !== projectId) return errResult("DEPENDENCY_PROJECT_MISMATCH", `依赖的委托属于其他项目：${dep.ref}`);
        if (other.delegationId === (input.delegationId ?? "")) return errResult("DEPENDENCY_SELF", "委托不能依赖自身");
        normalizedDeps.push(dep);
      } else {
        normalizedDeps.push(dep);
      }
    }
    const writeScopes = normalizeWriteScopes(input.writeScopes);
    if (writeScopes === null) return errResult("INVALID_WRITE_SCOPES", "writeScopes 必须是非空字符串数组");
    const deliveryCondition = typeof input.deliveryCondition === "string" ? input.deliveryCondition.trim() : "";
    if (!deliveryCondition) return errResult("DELIVERY_CONDITION_REQUIRED", "必须写清交付条件");
    const rawMax = input.maxAutoFollowups;
    const maxAutoFollowups =
      rawMax === undefined || rawMax === null ? DELEGATION_DEFAULT_MAX_AUTO_FOLLOWUPS : Number(rawMax);
    if (!Number.isInteger(maxAutoFollowups) || maxAutoFollowups < 0 || maxAutoFollowups > DELEGATION_MAX_AUTO_FOLLOWUPS_CEILING) {
      return errResult("INVALID_MAX_AUTO_FOLLOWUPS", `maxAutoFollowups 必须是 0..${DELEGATION_MAX_AUTO_FOLLOWUPS_CEILING} 的整数`);
    }
    const budgetRef = asStr(input.budgetRef);
    if (budgetRef && !this.store.getBudget(budgetRef)) {
      return errResult("BUDGET_REF_NOT_FOUND", `预算引用不存在：${budgetRef}`);
    }
    const resumeState =
      input.resumeState && typeof input.resumeState === "object" && !Array.isArray(input.resumeState)
        ? { ...input.resumeState }
        : {};
    const idempotencyKey =
      asStr(input.idempotencyKey) ??
      buildDelegationIdempotencyKey({
        projectId,
        sourceMessageId,
        toMembershipId,
        krId,
        krVersion,
        deliveryCondition,
        streamId,
      });
    const existing = this.store.getDelegationByIdempotencyKey(idempotencyKey);
    if (existing) return okResult(existing);
    const delegationId = asStr(input.delegationId) ?? nextId("delegation");
    if (this.store.getDelegation(delegationId)) return errResult("DELEGATION_ID_CONFLICT", `委托 ID 已存在：${delegationId}`);

    try {
      const { delegation } = this.store.runInTransaction(() => {
        const createdRow = this.store.createDelegation({
          delegationId,
          projectId,
          krId,
          krVersion,
          streamId,
          fromSessionUid,
          fromMembershipId,
          toMembershipId,
          toSessionUid: membership.sessionUid,
          dependsOn: normalizedDeps,
          writeScopes,
          sourceMessageId,
          deliveryCondition,
          maxAutoFollowups,
          budgetRef,
          resumeState,
          idempotencyKey,
          status: "queued",
          createdAt: now,
        });
        if (createdRow.created) {
          const refs: Array<{ kind: string; id: string }> = [
            { kind: "project", id: projectId },
            { kind: "delegation", id: delegationId },
            { kind: "project_membership", id: toMembershipId },
          ];
          if (krId) refs.push({ kind: "key_result", id: krId });
          if (session) refs.push({ kind: "session", id: session.sessionUid });
          this.emitEvent({
            type: "delegation.created",
            actor: { kind: "plugin", id: "delegation-coordinator" },
            subject: { kind: "delegation", id: delegationId },
            payload: {
              projectId,
              delegationId,
              krId,
              krVersion,
              streamId,
              toMembershipId,
              toSessionUid: membership.sessionUid,
              fromMembershipId,
              fromSessionUid,
              sourceMessageId,
              deliveryCondition,
              maxAutoFollowups,
              budgetRef,
              dependsOn: normalizedDeps,
              writeScopes,
              idempotencyKey,
            },
            refs,
            traceId: nextId("trace"),
          });
        }
        return createdRow;
      });
      return okResult(delegation);
    } catch (err) {
      return errResult("DELEGATION_CREATE_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  // ── Steering assignment intake (automatic delegation ledger wiring) ────────────────────────

  /**
   * Deterministic auto-intake called by `SteeringDispatcher.dispatchSteeringMessage` AFTER the
   * existing recipient resolution + hop-limit / explicit-`none` guards and BEFORE any prompt is
   * delivered ("write the ledger first, then dispatch"). It never changes who is messaged:
   * the dispatcher still delivers exactly its own resolution.targets through its own channels.
   *
   * Only a message passing the pure strong-intent gates in `domain/delegation-intake.ts` creates
   * rows (human owner or verified project PM/Leader sender + individually addressed active seats
   * + a deterministic directive). Binding failures (unbound session, cross-project seat, stale
   * session binding, retired/achieved KR …) are returned as `rejected` and create nothing.
   *
   * Idempotency: the stable key is the existing `buildDelegationIdempotencyKey` over
   * (project, source_message_id, to_membership, stream, KR, version, delivery condition), so a
   * replayed message returns the existing row untouched — a cancelled/done delegation is never
   * resurrected or overwritten. Remote seats are recorded then blocked fail-closed because the
   * coordinator can only deliver through the local DSH `promptSession` path.
   */
  intakeSteeringAssignment(input: SteeringAssignmentIntakeRequest): SteeringAssignmentIntakeResult {
    const projectId = asStr(input?.projectId);
    if (!projectId) return { eligible: false, reason: "invalid_project", accepted: [], rejected: [] };
    const rawMessage = input.message;
    const messageId = asStr(rawMessage?.messageId);
    const body = typeof rawMessage?.body === "string" ? rawMessage.body : "";
    if (!messageId || !body.trim()) {
      return { eligible: false, reason: "invalid_message", accepted: [], rejected: [] };
    }

    let senderRole: DelegationIntakeSenderRole = "unknown";
    let fromMembershipId: string | null = null;
    if (input.senderKind === "human") {
      senderRole = "owner";
    } else if (input.senderKind === "bot") {
      const senderSessionUid = asStr(rawMessage.sessionUid);
      if (senderSessionUid) {
        const senderMembership = this.store.findActiveMembershipBySessionUid(projectId, senderSessionUid);
        if (senderMembership) {
          fromMembershipId = senderMembership.membershipId;
          senderRole =
            senderMembership.role === "pm" || senderMembership.role === "leader" || senderMembership.role === "worker"
              ? senderMembership.role
              : "unknown";
        }
      }
    }

    const snapshot = {
      messageId,
      roomId: asStr(rawMessage.roomId) ?? "",
      actor: asStr(rawMessage.actor) ?? "",
      kind: asStr(rawMessage.kind) ?? "",
      body,
      mentions: Array.isArray(rawMessage.mentions)
        ? rawMessage.mentions.filter((x): x is string => typeof x === "string")
        : [],
      refs: Array.isArray(rawMessage.refs)
        ? rawMessage.refs.filter((x): x is string => typeof x === "string")
        : [],
      threadId: asStr(rawMessage.threadId),
      sessionUid: asStr(rawMessage.sessionUid),
      botId: asStr(rawMessage.botId),
      hopCount: typeof rawMessage.hopCount === "number" ? rawMessage.hopCount : 0,
      deliveryDetail:
        rawMessage.deliveryDetail && typeof rawMessage.deliveryDetail === "object"
          ? rawMessage.deliveryDetail
          : {},
    };
    const targets: DelegationIntakeTarget[] = (Array.isArray(input.targets) ? input.targets : [])
      .filter((t): t is DelegationIntakeTarget => typeof t === "object" && t !== null)
      .map((t) => ({
        membershipId: typeof t.membershipId === "string" ? t.membershipId.trim() : "",
        botId: typeof t.botId === "string" ? t.botId : "",
        role: typeof t.role === "string" ? t.role : "",
        streamId: asStr(t.streamId),
        sessionUid: asStr(t.sessionUid),
        hostSessionId: asStr(t.hostSessionId),
        matchedBy: typeof t.matchedBy === "string" ? t.matchedBy : "",
      }))
      .filter((t) => t.membershipId.length > 0);
    const explicitWriteScopes = Array.isArray(input.writeScopes)
      ? input.writeScopes.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
      : null;
    const classification = classifyDelegationIntake({
      senderKind: input.senderKind,
      senderRole,
      message: snapshot,
      targets,
      ...(explicitWriteScopes && explicitWriteScopes.length > 0 ? { explicitWriteScopes } : {}),
    });
    if (!classification.eligible) {
      return { eligible: false, reason: classification.reason, accepted: [], rejected: [] };
    }

    // KR binding comes ONLY from explicit structured `refs` pointing at a KR of THIS project and
    // exactly one distinct KR; multiple/unknown refs leave krId null (never guessed from prose).
    const krIds = new Set<string>();
    for (const rawRef of snapshot.refs) {
      const ref = rawRef.trim();
      if (!ref) continue;
      const candidate = ref.startsWith("kr:") ? ref.slice(3).trim() : ref;
      if (!candidate) continue;
      const kr = this.store.getKrState(candidate);
      if (kr && kr.projectId === projectId) krIds.add(kr.krId);
    }
    let krId: string | null = null;
    let krVersion: number | null = null;
    if (krIds.size === 1) {
      krId = [...krIds][0]!;
      krVersion = this.store.getKrState(krId)?.version ?? null;
    }

    const deliveryCondition = body.trim().slice(0, 500);
    const accepted: Array<{ readonly delegationId: string; readonly status: DelegationStatus }> = [];
    const rejected: Array<{ readonly membershipId: string; readonly code: string }> = [];
    for (const target of classification.targets) {
      const created = this.createDelegation({
        projectId,
        ...(krId && krVersion !== null ? { krId, krVersion } : {}),
        streamId: target.streamId ?? null,
        fromMembershipId,
        fromSessionUid: input.senderKind === "bot" ? snapshot.sessionUid : null,
        toMembershipId: target.membershipId,
        ...(target.sessionUid ? { toSessionUid: target.sessionUid } : {}),
        dependsOn: [],
        writeScopes: [...classification.writeScopes],
        sourceMessageId: messageId,
        deliveryCondition,
        resumeState: {
          origin: "steering_intake",
          sourceRoomId: snapshot.roomId || null,
          sourceThreadId: snapshot.threadId,
          matchedBy: target.matchedBy,
          senderKind: input.senderKind,
        },
      });
      if (!created.ok) {
        rejected.push({ membershipId: target.membershipId, code: created.code });
        continue;
      }
      let d = created.data;
      const membership = this.store.getMembershipState(target.membershipId);
      if (membership?.runtimeNodeId && !isDelegationTerminal(d.status) && d.status !== "blocked") {
        // Fail closed: the coordinator's only delivery port is the LOCAL DSH promptSession; a
        // remote-station seat must never be woken locally or fall back to another session.
        this.blockDelegation(d, "RESPONSIBLE_MEMBERSHIP_REMOTE_UNSUPPORTED", {
          now: this.nowIso(),
          detail: { membershipId: target.membershipId, runtimeNodeId: membership.runtimeNodeId, stage: "intake" },
        });
        d = this.store.getDelegation(d.delegationId) ?? d;
      }
      accepted.push({ delegationId: d.delegationId, status: d.status });
    }
    return { eligible: true, reason: classification.reason, accepted, rejected };
  }

  /**
   * Record the dispatcher's per-target delivery receipts as one trusted, hash-chained event.
   * The ledger is updated only when the pump consumes the event (same model as KR/validation
   * facts). No event is emitted when no non-terminal delegation references this message.
   */
  recordAssignmentDispatchOutcome(input: SteeringAssignmentDispatchOutcome): { readonly recorded: boolean; readonly eventId?: string } {
    const projectId = asStr(input?.projectId);
    const messageId = asStr(input?.messageId);
    if (!projectId || !messageId) return { recorded: false };
    const rawTargets = Array.isArray(input.targets) ? input.targets : [];
    const targets = rawTargets
      .filter((t): t is NonNullable<typeof t> => typeof t === "object" && t !== null)
      .map((t) => ({
        membershipId: asStr(t.membershipId) ?? "",
        status: asStr(t.status) ?? "failed",
        ...(asStr(t.code) ? { code: asStr(t.code) } : {}),
        ...(asStr(t.reason) ? { reason: asStr(t.reason)!.slice(0, 300) } : {}),
        ...(asStr(t.requestId) ? { requestId: asStr(t.requestId) } : {}),
      }))
      .filter((t) => t.membershipId.length > 0);
    if (targets.length === 0) return { recorded: false };
    const related = this.store
      .listDelegations({ projectId, nonTerminalOnly: true })
      .filter((d) => d.sourceMessageId === messageId);
    if (related.length === 0) return { recorded: false };
    const roomId = asStr(input.roomId);
    const emitted = this.emitEvent({
      type: "delegation.assignment_dispatched",
      actor: { kind: "plugin", id: "delegation-coordinator" },
      subject: { kind: "room_message", id: messageId },
      payload: { projectId, messageId, ...(roomId ? { roomId } : {}), targets },
      refs: [
        { kind: "project", id: projectId },
        { kind: "room_message", id: messageId },
        ...related.map((d) => ({ kind: "delegation", id: d.delegationId })),
      ],
      traceId: nextId("trace"),
    });
    return emitted ? { recorded: true, eventId: emitted.eventId } : { recorded: false };
  }

  /**
   * Record a terminal local target receipt observed by the existing `SteeringDispatcher` outcome
   * tracker (host turn/end). Also event-sourced: the pump blocks the delegation on a failed /
   * unavailable target turn or refreshes it on a completed one; it never re-prompts anyone.
   */
  recordTargetReceipt(input: SteeringTargetReceiptObservation): { readonly recorded: boolean; readonly eventId?: string } {
    const messageId = asStr(input?.messageId);
    const membershipId = asStr(input?.membershipId);
    const status = asStr(input?.status);
    if (!messageId || !membershipId || !status) return { recorded: false };
    const related = this.store
      .listDelegations({ nonTerminalOnly: true })
      .filter((d) => d.sourceMessageId === messageId && d.toMembershipId === membershipId);
    if (related.length === 0) return { recorded: false };
    const projectId = related[0]!.projectId;
    const runStage = asStr(input.runStage);
    const code = asStr(input.code);
    const reason = asStr(input.reason);
    const requestId = asStr(input.requestId);
    const emitted = this.emitEvent({
      type: "delegation.target_receipt",
      actor: { kind: "plugin", id: "delegation-coordinator" },
      subject: { kind: "room_message", id: messageId },
      payload: {
        projectId,
        messageId,
        membershipId,
        status,
        ...(runStage ? { runStage } : {}),
        ...(code ? { code } : {}),
        ...(reason ? { reason: reason.slice(0, 300) } : {}),
        ...(requestId ? { requestId } : {}),
      },
      refs: [
        { kind: "project", id: projectId },
        { kind: "room_message", id: messageId },
        ...related.map((d) => ({ kind: "delegation", id: d.delegationId })),
      ],
      traceId: nextId("trace"),
    });
    return emitted ? { recorded: true, eventId: emitted.eventId } : { recorded: false };
  }

  /**
   * Owner "stop": cancel a delegation and every still-pending automatic follow-up. Terminal
   * delegations cannot be cancelled again. Never touches already-delivered prompts.
   */
  cancelDelegation(delegationId: string, reason: string = "owner_stop"): DomainResult<DelegationView> {
    const now = this.nowIso();
    try {
      const out = this.store.runInTransaction(() => {
        const d = this.store.getDelegation(delegationId);
        if (!d) return errResult<DelegationView>("DELEGATION_NOT_FOUND", `未找到委托：${delegationId}`);
        if (isDelegationTerminal(d.status)) {
          return errResult<DelegationView>("DELEGATION_TERMINAL", `委托已处于终态 ${d.status}，不能取消`);
        }
        const patched = this.store.patchDelegation(
          delegationId,
          d.rowVersion,
          { status: "cancelled", blockedReason: null, completedAt: now, lastEventId: d.lastEventId, resumeState: { ...d.resumeState, cancelledReason: reason } },
          now,
        );
        if (!patched) return errResult<DelegationView>("DELEGATION_VERSION_CONFLICT", "委托状态发生并发变化");
        this.store.recordTransition({
          delegationId,
          transitionKey: `${delegationId}|cancel|${now}|${d.rowVersion}`,
          cause: "owner_stop",
          eventId: null,
          eventSeq: null,
          fromStatus: d.status,
          toStatus: "cancelled",
          detail: { reason },
          createdAt: now,
        });
        this.store.cancelPendingWakeups(delegationId, "delegation_cancelled", now);
        this.emitEvent({
          type: "delegation.cancelled",
          actor: { kind: "plugin", id: "delegation-coordinator" },
          subject: { kind: "delegation", id: delegationId },
          payload: { projectId: d.projectId, delegationId, reason, fromStatus: d.status },
          refs: [{ kind: "project", id: d.projectId }, { kind: "delegation", id: delegationId }],
          traceId: nextId("trace"),
        });
        return okResult(patched);
      });
      return out;
    } catch (err) {
      return errResult("DELEGATION_CANCEL_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  /** Explicit owner resume of a blocked delegation (re-enters the event-driven path once). */
  async resumeDelegation(delegationId: string, options: { readonly resetAttempts?: boolean } = {}): Promise<DomainResult<DelegationView>> {
    const now = this.nowIso();
    const d = this.store.getDelegation(delegationId);
    if (!d) return errResult("DELEGATION_NOT_FOUND", `未找到委托：${delegationId}`);
    if (d.status !== "blocked") return errResult("DELEGATION_NOT_BLOCKED", `仅 blocked 委托可恢复（当前 ${d.status}）`);
    const emitted = this.emitEvent({
      type: "delegation.resumed",
      actor: { kind: "human", id: "owner" },
      subject: { kind: "delegation", id: delegationId },
      payload: {
        projectId: d.projectId,
        delegationId,
        resetAttempts: options.resetAttempts === true,
        reason: "owner_resume",
      },
      refs: [{ kind: "project", id: d.projectId }, { kind: "delegation", id: delegationId }],
      traceId: nextId("trace"),
    });
    if (!emitted) return errResult("EVENT_APPEND_UNAVAILABLE", "无法写入恢复事件（未接入事件存储）");
    await this.tick();
    const fresh = this.store.getDelegation(delegationId);
    if (!fresh) return errResult("DELEGATION_NOT_FOUND", `未找到委托：${delegationId}`);
    void now;
    return okResult(fresh);
  }

  /** Record a validation verdict from the independent validator session (new trusted fact). */
  recordValidationOutcome(input: RecordValidationOutcomeInput): DomainResult<{ readonly eventId: string }> {
    const reporter = this.store.getDelegation(asStr(input.delegationId) ?? "");
    if (!reporter) return errResult("DELEGATION_NOT_FOUND", `未找到验证方委托：${String(input.delegationId)}`);
    if (input.result !== "passed" && input.result !== "failed") return errResult("INVALID_VALIDATION_RESULT", "result 仅支持 passed/failed");
    const krId = asStr(input.krId);
    const deliveryId = asStr(input.deliveryId);
    const targetDelegationId = asStr(input.targetDelegationId);
    if (!krId && !targetDelegationId) {
      return errResult("VALIDATION_TARGET_REQUIRED", "验证结论必须绑定 krId 或 targetDelegationId");
    }
    if (krId) {
      const kr = this.store.getKrState(krId);
      if (!kr) return errResult("KR_NOT_FOUND", `未找到关键成果：${krId}`);
      if (kr.projectId !== reporter.projectId) return errResult("KR_PROJECT_MISMATCH", "验证结论的关键成果不属于验证方所在项目");
    }
    if (targetDelegationId) {
      const target = this.store.getDelegation(targetDelegationId);
      if (!target) return errResult("TARGET_DELEGATION_NOT_FOUND", `未找到被验证委托：${targetDelegationId}`);
      if (target.projectId !== reporter.projectId) return errResult("TARGET_PROJECT_MISMATCH", "被验证委托与验证方不在同一项目");
    }
    const normalizedNote = typeof input.note === "string" ? input.note.trim() : "";
    const payload: Record<string, unknown> = {
      projectId: reporter.projectId,
      delegationId: reporter.delegationId,
      result: input.result,
      ...(krId ? { krId } : {}),
      ...(deliveryId ? { deliveryId } : {}),
      ...(targetDelegationId ? { targetDelegationId } : {}),
      ...(normalizedNote ? { note: normalizedNote } : {}),
    };
    const refs: Array<{ kind: string; id: string }> = [
      { kind: "project", id: reporter.projectId },
      { kind: "delegation", id: reporter.delegationId },
    ];
    if (krId) refs.push({ kind: "key_result", id: krId });
    if (deliveryId) refs.push({ kind: "kr_delivery", id: deliveryId });
    if (targetDelegationId) refs.push({ kind: "delegation", id: targetDelegationId });
    const emitted = this.emitEvent({
      type: input.result === "passed" ? "delegation.validation_passed" : "delegation.validation_failed",
      actor: { kind: input.actorKind ?? "bot", id: asStr(input.actorId) ?? reporter.toMembershipId },
      subject: { kind: "delegation", id: reporter.delegationId },
      payload,
      refs,
      traceId: nextId("trace"),
    });
    if (!emitted) return errResult("EVENT_APPEND_UNAVAILABLE", "无法写入验证事件（未接入事件存储）");
    return okResult({ eventId: emitted.eventId });
  }

  /** Record a timeout fact for one delegation (wakes the responsible session once, bounded). */
  recordTimeout(delegationId: string, note?: string): DomainResult<{ readonly eventId: string }> {
    const d = this.store.getDelegation(delegationId);
    if (!d) return errResult("DELEGATION_NOT_FOUND", `未找到委托：${delegationId}`);
    const emitted = this.emitEvent({
      type: "delegation.timeout",
      actor: { kind: "plugin", id: "delegation-coordinator" },
      subject: { kind: "delegation", id: delegationId },
      payload: { projectId: d.projectId, delegationId, ...(note ? { note: note.trim().slice(0, 300) } : {}) },
      refs: [{ kind: "project", id: d.projectId }, { kind: "delegation", id: delegationId }],
      traceId: nextId("trace"),
    });
    if (!emitted) return errResult("EVENT_APPEND_UNAVAILABLE", "无法写入超时事件（未接入事件存储）");
    return okResult({ eventId: emitted.eventId });
  }

  /** Release an external task/event dependency (`{kind:'task'|'event', ref, on}`). */
  signalDependencyReleased(input: {
    readonly kind: "task" | "event";
    readonly ref: string;
    readonly on: string;
    readonly projectId?: string | null;
    readonly version?: number | null;
  }): DomainResult<{ readonly eventId: string }> {
    const ref = asStr(input.ref);
    const on = asStr(input.on);
    if (!ref || !on) return errResult("INVALID_DEPENDENCY_FACT", "ref 与 on 不能为空");
    const emitted = this.emitEvent({
      type: "delegation.dependency_released",
      actor: { kind: "plugin", id: "delegation-coordinator" },
      subject: { kind: "delegation_dependency", id: `${input.kind}:${ref}` },
      payload: {
        ...(asStr(input.projectId) ? { projectId: asStr(input.projectId) } : {}),
        kind: input.kind,
        ref,
        on,
        ...(input.version !== undefined && input.version !== null ? { version: input.version } : {}),
      },
      refs: [{ kind: input.kind, id: ref }, ...(asStr(input.projectId) ? [{ kind: "project", id: asStr(input.projectId)! }] : [])],
      traceId: nextId("trace"),
    });
    if (!emitted) return errResult("EVENT_APPEND_UNAVAILABLE", "无法写入依赖解除事件（未接入事件存储）");
    return okResult({ eventId: emitted.eventId });
  }

  // ── Tick: single-flight event pump + due wakeup delivery ──────────────────────────────────

  /** Run one deterministic pump pass. Concurrent callers coalesce into the same in-flight pass. */
  tick(): Promise<DelegationTickResult> {
    if (this.disposed) return Promise.resolve(EMPTY_TICK);
    if (this.inFlight) {
      this.rerunRequested = true;
      return this.inFlight;
    }
    const p = this.runTick()
      .catch((err): DelegationTickResult => {
        this.warn(`tick failed: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
        return { ...EMPTY_TICK };
      })
      .finally(() => {
        this.inFlight = null;
        if (this.rerunRequested && !this.disposed) {
          this.rerunRequested = false;
          queueMicrotask(() => {
            void this.tick().catch(() => {});
          });
        }
      });
    this.inFlight = p;
    return p;
  }

  private async runTick(): Promise<DelegationTickResult> {
    const now = this.nowIso();
    this.counters = { wakeupsCreated: 0, wakeupsDelivered: 0, wakeupsFailed: 0, blocked: 0, completed: 0 };
    let eventsProcessed = 0;
    if (!this.booted) {
      this.booted = true;
      this.recoverOnBoot(now);
    }
    this.enforceAllKrBindings(now);
    for (let round = 0; round < this.maxRoundsPerTick; round += 1) {
      let acted = false;
      for (let i = 0; i < this.maxEventsPerTick; i += 1) {
        if (this.disposed) break;
        const cursor = this.store.getEventCursor();
        const rows = this.store.listEventsAfterSeq(cursor, 1);
        if (rows.length === 0) break;
        const ev = rows[0]!;
        try {
          this.store.runInTransaction(() => {
            this.handleEventRow(ev, now);
            this.store.setEventCursor(ev.seq, now);
          });
        } catch (err) {
          // Rolled back: a settlement recorded inside the failed transaction is not real.
          this.pendingSettlements.length = 0;
          this.warn(`event ${ev.seq} (${ev.type}) failed; cursor kept for retry: ${err instanceof Error ? err.message : String(err)}`);
          break;
        }
        // ADR-4: sample real outcomes only after the settlement transaction has committed.
        this.drainSettledOutcomes();
        eventsProcessed += 1;
        acted = true;
      }
      if (this.disposed) break;
      if (this.autoWakeEnabled) {
        const delivered = await this.deliverDueWakeups(now);
        acted = acted || delivered;
      }
      if (!acted) break;
    }
    return {
      eventsProcessed,
      wakeupsCreated: this.counters.wakeupsCreated,
      wakeupsDelivered: this.counters.wakeupsDelivered,
      wakeupsFailed: this.counters.wakeupsFailed,
      blocked: this.counters.blocked,
      completed: this.counters.completed,
    };
  }

  /** Boot recovery: never re-deliver a wakeup that may already have reached the host. */
  private recoverOnBoot(now: string): void {
    let stale: readonly DelegationWakeupView[] = [];
    try {
      stale = this.store.markStaleDeliveringUncertain("WAKEUP_OUTCOME_UNCERTAIN_ON_RESTART", now);
    } catch (err) {
      this.warn(`boot recovery scan failed: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    for (const w of stale) {
      const d = this.store.getDelegation(w.delegationId);
      if (d && !isDelegationTerminal(d.status)) {
        this.blockDelegation(d, "WAKEUP_OUTCOME_UNCERTAIN_ON_RESTART", { now, wakeupId: w.wakeupId, eventId: w.causeEventId, detail: { causeKind: w.causeKind } });
      }
    }
  }

  // ── Event handling ────────────────────────────────────────────────────────────────────────

  private handleEventRow(ev: DelegationEventRow, now: string): void {
    const p = ev.payload;
    const subjectId = asStr(ev.subject.id);
    const subjectKind = asStr(ev.subject.kind);
    // Any event naming a KR triggers the version/retirement guard (fail-closed on stale bindings).
    const mentionedKr = asStr(p.krId);
    if (mentionedKr) this.enforceKrBinding(mentionedKr, ev, now);

    switch (ev.type) {
      case "project.kr_delivery_submitted": {
        const krId = asStr(p.krId);
        const deliveryId = asStr(p.deliveryId);
        if (!krId || !deliveryId) return;
        const kr = this.store.getKrState(krId);
        const eventVersion = asNum(p.krVersion) ?? kr?.version ?? null;
        const delivery = this.store.getKrDeliveryState(deliveryId);
        const projectId = asStr(p.projectId) ?? kr?.projectId ?? null;
        for (const d of this.store.listDelegations({ krId, nonTerminalOnly: true })) {
          if (projectId && d.projectId !== projectId) continue;
          if (!["queued", "active", "needs_rework", "waiting_validation"].includes(d.status)) continue;
          if (d.krVersion !== null && eventVersion !== null && d.krVersion !== eventVersion) continue;
          if (d.evidenceRef === deliveryId) continue;
          if (d.evidenceRef && delivery) {
            const prev = this.store.getKrDeliveryState(d.evidenceRef);
            if (prev) {
              const isNewer = delivery.supersedesDeliveryId === prev.deliveryId || delivery.createdAt > prev.createdAt;
              if (!isNewer) continue; // delayed/duplicate submission of an older delivery
            }
          }
          const nextStatus: DelegationStatus = d.status === "waiting_validation" ? d.status : "waiting_validation";
          const patched = this.store.patchDelegation(
            d.delegationId,
            d.rowVersion,
            {
              ...(nextStatus !== d.status ? { status: nextStatus } : {}),
              evidenceRef: deliveryId,
              lastEventId: ev.eventId,
              resumeState: { ...d.resumeState, lastDeliveryId: deliveryId, lastSubmittedAt: ev.ts, validationPassed: false, validationEventId: null },
            },
            now,
          );
          if (patched) {
            this.store.recordTransition({
              delegationId: d.delegationId,
              transitionKey: `${d.delegationId}|${ev.eventId}|kr_delivery_submitted`,
              cause: "kr_delivery_submitted",
              eventId: ev.eventId,
              eventSeq: ev.seq,
              fromStatus: d.status,
              toStatus: nextStatus,
              detail: { deliveryId },
              createdAt: now,
            });
          }
        }
        this.releaseDepsForFact({ kind: "kr", ref: krId, on: "submitted", ...(eventVersion !== null ? { version: eventVersion } : {}) }, ev, now, projectId ?? undefined);
        return;
      }

      case "project.kr_delivery_rejected": {
        const krId = asStr(p.krId);
        if (!krId) return;
        const kr = this.store.getKrState(krId);
        const deliveryId = asStr(p.deliveryId);
        const eventVersion = asNum(p.krVersion) ?? kr?.version ?? null;
        const projectId = asStr(p.projectId) ?? kr?.projectId ?? null;
        for (const d of this.store.listDelegations({ krId, nonTerminalOnly: true })) {
          if (!["waiting_validation", "active", "queued"].includes(d.status)) continue;
          if (d.krVersion !== null && eventVersion !== null && d.krVersion !== eventVersion) continue;
          if (d.evidenceRef && deliveryId && d.evidenceRef !== deliveryId) continue;
          const patched = this.store.patchDelegation(d.delegationId, d.rowVersion, { lastEventId: ev.eventId }, now);
          if (patched) {
            this.enqueueWake(patched, {
              causeKind: "kr_delivery_rejected",
              targetStatus: "needs_rework",
              event: ev,
              note: asStr(p.note) ?? (deliveryId ? `交付 ${deliveryId} 被退回` : "交付被退回返工"),
              now,
            });
          }
        }
        this.releaseDepsForFact({ kind: "kr", ref: krId, on: "rejected", ...(eventVersion !== null ? { version: eventVersion } : {}) }, ev, now, projectId ?? undefined);
        return;
      }

      case "project.kr_delivery_accepted": {
        const krId = asStr(p.krId);
        if (!krId) return;
        const kr = this.store.getKrState(krId);
        const eventVersion = asNum(p.krVersion) ?? kr?.version ?? null;
        this.releaseDepsForFact({ kind: "kr", ref: krId, on: "accepted", ...(eventVersion !== null ? { version: eventVersion } : {}) }, ev, now, asStr(p.projectId) ?? kr?.projectId ?? undefined);
        return;
      }

      case "project.kr_achieved": {
        const krId = asStr(p.krId);
        if (!krId) return;
        const kr = this.store.getKrState(krId);
        const version = asNum(p.version) ?? asNum(p.krVersion) ?? kr?.version ?? null;
        for (const d of this.store.listDelegations({ krId, nonTerminalOnly: true })) {
          if (d.krVersion !== null && version !== null && d.krVersion !== version) continue; // other version, not this achievement
          this.completeDelegation(d, "done", "kr_achieved", ev, { viaDeliveryId: asStr(p.viaDeliveryId), achievedAt: asStr(p.achievedAt) }, now);
        }
        this.releaseDepsForFact({ kind: "kr", ref: krId, on: "achieved", ...(version !== null ? { version } : {}) }, ev, now, asStr(p.projectId) ?? kr?.projectId ?? undefined);
        return;
      }

      case "delegation.validation_failed": {
        const reporterId = asStr(p.delegationId) ?? (subjectKind === "delegation" ? subjectId : null);
        const targetId = asStr(p.targetDelegationId);
        const krId = asStr(p.krId);
        const deliveryId = asStr(p.deliveryId);
        const note = asStr(p.note) ?? "";
        const targetIds: string[] = [];
        if (targetId) {
          targetIds.push(targetId);
        } else if (krId) {
          const kr = this.store.getKrState(krId);
          for (const d of this.store.listDelegations({ krId, nonTerminalOnly: true })) {
            if (d.delegationId === reporterId) continue;
            if (d.status !== "waiting_validation") continue;
            if (kr && d.krVersion !== null && d.krVersion !== kr.version) continue;
            if (deliveryId && d.evidenceRef !== deliveryId) continue;
            targetIds.push(d.delegationId);
          }
        }
        let applied = 0;
        for (const tid of targetIds) {
          if (tid === reporterId) continue;
          const t = this.store.getDelegation(tid);
          if (!t || isDelegationTerminal(t.status)) continue;
          if (!["waiting_validation", "active", "queued"].includes(t.status)) continue; // already in rework: do not re-wake
          if (deliveryId && t.evidenceRef && t.evidenceRef !== deliveryId) continue; // stale verdict for an older delivery
          if (t.krId) {
            const kr = this.store.getKrState(t.krId);
            if (!kr) {
              this.blockDelegation(t, "KR_NOT_FOUND", { now, eventId: ev.eventId, eventSeq: ev.seq });
              continue;
            }
            if (t.krVersion !== kr.version) {
              this.blockDelegation(t, "KR_VERSION_CHANGED", { now, eventId: ev.eventId, eventSeq: ev.seq });
              continue;
            }
          }
          const patched = this.store.patchDelegation(t.delegationId, t.rowVersion, { lastEventId: ev.eventId }, now);
          if (patched) {
            const created = this.enqueueWake(patched, {
              causeKind: "validation_failed",
              targetStatus: "needs_rework",
              event: ev,
              note: note || "独立验证未通过，需返工",
              now,
            });
            if (created) applied += 1;
          }
        }
        if (applied > 0 && reporterId) {
          const rep = this.store.getDelegation(reporterId);
          if (rep && (rep.status === "active" || rep.status === "waiting_validation")) {
            const reset = resetDependenciesForKind(rep.dependsOn, "kr");
            const patched = this.store.patchDelegation(
              rep.delegationId,
              rep.rowVersion,
              {
                status: "queued",
                dependsOn: reset.dependencies,
                lastEventId: ev.eventId,
                resumeState: { ...rep.resumeState, lastValidation: "failed", lastValidationNote: note, lastValidationEventId: ev.eventId },
              },
              now,
            );
            if (patched) {
              this.store.recordTransition({
                delegationId: rep.delegationId,
                transitionKey: `${rep.delegationId}|${ev.eventId}|validation_failed_reporter`,
                cause: "validation_failed",
                eventId: ev.eventId,
                eventSeq: ev.seq,
                fromStatus: rep.status,
                toStatus: "queued",
                detail: { reporter: true, note },
                createdAt: now,
              });
            }
          }
        }
        return;
      }

      case "delegation.validation_passed": {
        const reporterId = asStr(p.delegationId) ?? (subjectKind === "delegation" ? subjectId : null);
        const targetId = asStr(p.targetDelegationId);
        const krId = asStr(p.krId);
        const deliveryId = asStr(p.deliveryId);
        const note = asStr(p.note) ?? "";
        const targets: DelegationView[] = [];
        if (targetId) {
          const t = this.store.getDelegation(targetId);
          if (t && t.status === "waiting_validation" && (!deliveryId || t.evidenceRef === deliveryId)) targets.push(t);
        } else if (krId) {
          const kr = this.store.getKrState(krId);
          for (const d of this.store.listDelegations({ krId, nonTerminalOnly: true })) {
            if (d.delegationId === reporterId) continue;
            if (d.status !== "waiting_validation") continue;
            if (kr && d.krVersion !== null && d.krVersion !== kr.version) continue;
            if (deliveryId && d.evidenceRef !== deliveryId) continue;
            targets.push(d);
          }
        }
        let applied = 0;
        for (const t of targets) {
          if (t.krId) {
            // KR-bound work still waits for the human owner's acceptance: validation is not acceptance.
            const patched = this.store.patchDelegation(
              t.delegationId,
              t.rowVersion,
              {
                lastEventId: ev.eventId,
                resumeState: { ...t.resumeState, validationPassed: true, validationNote: note, validationEventId: ev.eventId, validationPassedAt: ev.ts },
              },
              now,
            );
            if (patched) {
              applied += 1;
              this.store.recordTransition({
                delegationId: t.delegationId,
                transitionKey: `${t.delegationId}|${ev.eventId}|validation_passed`,
                cause: "validation_passed",
                eventId: ev.eventId,
                eventSeq: ev.seq,
                fromStatus: t.status,
                toStatus: t.status,
                detail: { awaiting: "owner_acceptance", note },
                createdAt: now,
              });
            }
          } else {
            if (this.completeDelegation(t, "done", "validation_passed", ev, { note }, now)) applied += 1;
          }
        }
        if (applied > 0 && reporterId && !targets.some((t) => t.delegationId === reporterId)) {
          const rep = this.store.getDelegation(reporterId);
          if (rep && !isDelegationTerminal(rep.status)) {
            this.completeDelegation(rep, "done", "validation_passed", ev, { note, validator: true }, now);
          }
        }
        return;
      }

      case "delegation.timeout": {
        const id = asStr(p.delegationId) ?? (subjectKind === "delegation" ? subjectId : null);
        const d = id ? this.store.getDelegation(id) : null;
        if (!d || isDelegationTerminal(d.status)) return;
        this.enqueueWake(d, {
          causeKind: "timeout",
          targetStatus: d.status === "queued" ? "active" : null,
          event: ev,
          note: asStr(p.note) ?? undefined,
          now,
        });
        return;
      }

      case "delegation.dependency_released": {
        const kind = asStr(p.kind);
        const ref = asStr(p.ref);
        const on = asStr(p.on);
        if (!kind || !ref || !on) return;
        if (kind !== "kr" && kind !== "delegation" && kind !== "task" && kind !== "event") return;
        const version = asNum(p.version);
        this.releaseDepsForFact(
          { kind, ref, on, ...(version !== null ? { version } : {}) },
          ev,
          now,
          asStr(p.projectId) ?? undefined,
        );
        return;
      }

      case "delegation.cancelled": {
        const id = asStr(p.delegationId) ?? (subjectKind === "delegation" ? subjectId : null);
        if (!id) return;
        const d = this.store.getDelegation(id);
        if (!d || isDelegationTerminal(d.status)) return;
        const patched = this.store.patchDelegation(
          id,
          d.rowVersion,
          { status: "cancelled", blockedReason: null, completedAt: now, lastEventId: ev.eventId, resumeState: { ...d.resumeState, cancelledReason: asStr(p.reason) ?? "cancelled" } },
          now,
        );
        if (patched) {
          this.store.recordTransition({
            delegationId: id,
            transitionKey: `${id}|${ev.eventId}|delegation_cancelled`,
            cause: "delegation_cancelled",
            eventId: ev.eventId,
            eventSeq: ev.seq,
            fromStatus: d.status,
            toStatus: "cancelled",
            detail: { reason: asStr(p.reason) },
            createdAt: now,
          });
          this.store.cancelPendingWakeups(id, "delegation_cancelled", now);
        }
        return;
      }

      case "delegation.resumed": {
        const id = asStr(p.delegationId) ?? (subjectKind === "delegation" ? subjectId : null);
        if (!id) return;
        const d = this.store.getDelegation(id);
        if (!d || d.status !== "blocked") return;
        const patched = this.store.patchDelegation(
          id,
          d.rowVersion,
          {
            status: "queued",
            blockedReason: null,
            lastEventId: ev.eventId,
            ...(p.resetAttempts === true ? { attempts: 0 } : {}),
            resumeState: { ...d.resumeState, resumedAt: ev.ts, resumedFromReason: d.blockedReason ?? "" },
          },
          now,
        );
        if (patched) {
          this.store.recordTransition({
            delegationId: id,
            transitionKey: `${id}|${ev.eventId}|delegation_resumed`,
            cause: "delegation_resumed",
            eventId: ev.eventId,
            eventSeq: ev.seq,
            fromStatus: "blocked",
            toStatus: "queued",
            detail: { resetAttempts: p.resetAttempts === true },
            createdAt: now,
          });
          this.enqueueWake(patched, { causeKind: "manual_resume", targetStatus: "active", event: ev, note: asStr(d.blockedReason) ?? undefined, now });
        }
        return;
      }

      case "delegation.assignment_dispatched": {
        const messageId = asStr(p.messageId);
        if (!messageId) return;
        const projectId = asStr(p.projectId);
        const rawTargets = Array.isArray(p.targets) ? p.targets : [];
        for (const raw of rawTargets) {
          if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
          const rec = raw as Record<string, unknown>;
          const membershipId = asStr(rec.membershipId);
          if (!membershipId) continue;
          const dispatchStatus = asStr(rec.status) ?? "failed";
          const code = asStr(rec.code);
          const requestId = asStr(rec.requestId);
          const succeeded = dispatchStatus === "queued" || dispatchStatus === "delivered";
          const matches = this.store
            .listDelegations({ ...(projectId ? { projectId } : {}), nonTerminalOnly: true })
            .filter((d) => d.sourceMessageId === messageId && d.toMembershipId === membershipId);
          for (const m of matches) {
            const d = this.store.getDelegation(m.delegationId);
            if (!d || isDelegationTerminal(d.status)) continue;
            if (succeeded) {
              // The assignment was accepted by the target session: queued -> active. Never re-wake
              // (the dispatcher already delivered the one prompt) and never un-block a remote seat.
              if (d.status !== "queued") continue;
              const patched = this.store.patchDelegation(
                d.delegationId,
                d.rowVersion,
                {
                  status: "active",
                  lastEventId: ev.eventId,
                  resumeState: {
                    ...d.resumeState,
                    lastDispatchStatus: dispatchStatus,
                    lastDispatchAt: ev.ts,
                    lastDispatchRequestId: requestId ?? null,
                    lastDispatchCode: null,
                  },
                },
                now,
              );
              if (patched) {
                this.store.recordTransition({
                  delegationId: d.delegationId,
                  transitionKey: `${d.delegationId}|${ev.eventId}|assignment_dispatched`,
                  cause: "assignment_dispatched",
                  eventId: ev.eventId,
                  eventSeq: ev.seq,
                  fromStatus: d.status,
                  toStatus: "active",
                  detail: { dispatchStatus, requestId: requestId ?? null },
                  createdAt: now,
                });
              }
            } else if (d.status === "queued" || d.status === "active") {
              this.blockDelegation(d, `DISPATCH_FAILED:${code ?? dispatchStatus}`, {
                now,
                eventId: ev.eventId,
                eventSeq: ev.seq,
                detail: { dispatchStatus, code: code ?? null, reason: asStr(rec.reason) ?? "" },
              });
            }
          }
        }
        return;
      }

      case "delegation.target_receipt": {
        const messageId = asStr(p.messageId);
        const membershipId = asStr(p.membershipId);
        if (!messageId || !membershipId) return;
        const projectId = asStr(p.projectId);
        const receiptStatus = asStr(p.status) ?? "";
        const code = asStr(p.code);
        const delivered = receiptStatus === "delivered";
        const failed = receiptStatus === "failed" || receiptStatus === "unavailable";
        if (!delivered && !failed) return;
        const requestId = asStr(p.requestId);
        const matches = this.store
          .listDelegations({ ...(projectId ? { projectId } : {}), nonTerminalOnly: true })
          .filter((d) => d.sourceMessageId === messageId && d.toMembershipId === membershipId);
        for (const m of matches) {
          const d = this.store.getDelegation(m.delegationId);
          if (!d || isDelegationTerminal(d.status)) continue;
          if (delivered) {
            if (d.status !== "queued" && d.status !== "active") continue;
            const nextStatus: DelegationStatus = d.status === "queued" ? "active" : d.status;
            const patched = this.store.patchDelegation(
              d.delegationId,
              d.rowVersion,
              {
                ...(nextStatus !== d.status ? { status: nextStatus } : {}),
                lastEventId: ev.eventId,
                resumeState: {
                  ...d.resumeState,
                  lastReceiptStatus: receiptStatus,
                  lastReceiptAt: ev.ts,
                  lastReceiptRequestId: requestId ?? null,
                },
              },
              now,
            );
            if (patched) {
              this.store.recordTransition({
                delegationId: d.delegationId,
                transitionKey: `${d.delegationId}|${ev.eventId}|target_receipt_confirmed`,
                cause: "target_receipt_confirmed",
                eventId: ev.eventId,
                eventSeq: ev.seq,
                fromStatus: d.status,
                toStatus: nextStatus,
                detail: { receiptStatus, requestId: requestId ?? null, runStage: asStr(p.runStage) ?? null },
                createdAt: now,
              });
            }
          } else if (d.status === "queued" || d.status === "active") {
            this.blockDelegation(d, `TARGET_RECEIPT_FAILED:${code ?? receiptStatus}`, {
              now,
              eventId: ev.eventId,
              eventSeq: ev.seq,
              detail: {
                receiptStatus,
                code: code ?? null,
                reason: asStr(p.reason) ?? "",
                requestId: requestId ?? null,
              },
            });
          }
        }
        return;
      }

      case "project.membership_removed": {
        const membershipId = subjectId ?? asStr(p.membershipId);
        if (!membershipId) return;
        for (const d of this.store.listDelegations({ toMembershipId: membershipId, nonTerminalOnly: true })) {
          this.blockDelegation(d, "RESPONSIBLE_MEMBERSHIP_INACTIVE", { now, eventId: ev.eventId, eventSeq: ev.seq });
        }
        return;
      }

      case "project.membership_session_bound": {
        const membershipId = subjectId ?? asStr(p.membershipId);
        if (!membershipId) return;
        const newSessionUid = asStr(p.sessionUid);
        for (const d of this.store.listDelegations({ toMembershipId: membershipId, nonTerminalOnly: true })) {
          if (d.toSessionUid !== newSessionUid) {
            this.blockDelegation(d, "RESPONSIBLE_SESSION_CHANGED", { now, eventId: ev.eventId, eventSeq: ev.seq });
          }
        }
        return;
      }

      case "project.role_session_retired": {
        const sessionUid = asStr(p.sessionUid);
        if (!sessionUid) return;
        for (const d of this.store.listDelegations({ nonTerminalOnly: true })) {
          if (d.toSessionUid === sessionUid) {
            this.blockDelegation(d, "RESPONSIBLE_SESSION_RETIRED", { now, eventId: ev.eventId, eventSeq: ev.seq });
          }
        }
        return;
      }

      default:
        return;
    }
  }

  // ── State helpers ─────────────────────────────────────────────────────────────────────────

  private enqueueWake(
    delegation: DelegationView,
    opts: {
      readonly causeKind: string;
      readonly targetStatus: DelegationStatus | null;
      readonly event: DelegationEventRow | null;
      readonly note?: string;
      readonly now: string;
      readonly eventKey?: string;
    },
  ): boolean {
    const d = this.store.getDelegation(delegation.delegationId);
    if (!d || isDelegationTerminal(d.status)) return false;
    const eid = opts.event?.eventId ?? null;
    const seq = opts.event?.seq ?? null;
    const eventKey = opts.eventKey ?? `${opts.causeKind}:${eid ?? `manual:${opts.now}`}`;
    const ctx = this.store.getDelegationContext(d.delegationId);
    const promptText = buildDelegationWakePrompt({
      delegation: d,
      causeKind: opts.causeKind,
      causeEventId: eid,
      projectKey: ctx?.project?.key ?? null,
      projectName: ctx?.project?.name ?? null,
      note: opts.note,
    });
    const inserted = this.store.insertWakeup({
      delegationId: d.delegationId,
      causeKind: opts.causeKind,
      causeEventId: eid,
      causeEventSeq: seq,
      eventKey,
      targetStatus: opts.targetStatus,
      prompt: { text: promptText, causeKind: opts.causeKind, ...(opts.note ? { note: opts.note } : {}) },
      createdAt: opts.now,
    });
    if (!inserted.created) return false;
    this.counters.wakeupsCreated += 1;
    const nextStatus = opts.targetStatus ?? d.status;
    const patched = this.store.patchDelegation(
      d.delegationId,
      d.rowVersion,
      {
        ...(nextStatus !== d.status ? { status: nextStatus } : {}),
        ...(eid ? { lastEventId: eid } : {}),
        resumeState: { ...d.resumeState, pendingCause: opts.causeKind, ...(opts.note ? { pendingNote: opts.note } : {}) },
      },
      opts.now,
    );
    if (!patched) return false;
    this.store.recordTransition({
      delegationId: d.delegationId,
      transitionKey: `${d.delegationId}|${eventKey}|${nextStatus}`,
      cause: opts.causeKind,
      eventId: eid,
      eventSeq: seq,
      fromStatus: d.status,
      toStatus: nextStatus,
      detail: { wakeupId: inserted.wakeup.wakeupId, ...(opts.note ? { note: opts.note } : {}) },
      createdAt: opts.now,
    });
    return true;
  }

  private blockDelegation(
    delegation: DelegationView,
    code: string,
    opts: { readonly now: string; readonly eventId?: string | null; readonly eventSeq?: number | null; readonly wakeupId?: string; readonly detail?: Record<string, unknown> },
  ): boolean {
    const d = this.store.getDelegation(delegation.delegationId);
    if (!d || isDelegationTerminal(d.status) || d.status === "blocked") return false;
    const patched = this.store.patchDelegation(
      d.delegationId,
      d.rowVersion,
      {
        status: "blocked",
        blockedReason: code,
        ...(opts.eventId ? { lastEventId: opts.eventId } : {}),
        resumeState: { ...d.resumeState, blockedAt: opts.now, blockedReason: code },
      },
      opts.now,
    );
    if (!patched) return false;
    this.counters.blocked += 1;
    this.store.cancelPendingWakeups(d.delegationId, code, opts.now);
    if (opts.wakeupId) {
      const w = this.store.getWakeup(opts.wakeupId);
      if (w && (w.status === "delivering" || w.status === "pending")) {
        this.store.updateWakeup(opts.wakeupId, { status: "failed", reason: code }, opts.now);
        this.counters.wakeupsFailed += 1;
      }
    }
    this.store.recordTransition({
      delegationId: d.delegationId,
      transitionKey: `${d.delegationId}|blocked|${opts.wakeupId ?? opts.eventId ?? code}|${d.rowVersion}`,
      cause: "blocked",
      eventId: opts.eventId ?? null,
      eventSeq: opts.eventSeq ?? null,
      fromStatus: d.status,
      toStatus: "blocked",
      detail: { code, ...(opts.detail ?? {}) },
      createdAt: opts.now,
    });
    return true;
  }

  private completeDelegation(
    delegation: DelegationView,
    status: DelegationStatus,
    cause: string,
    ev: DelegationEventRow | null,
    detail: Record<string, unknown>,
    now: string,
  ): boolean {
    const d = this.store.getDelegation(delegation.delegationId);
    if (!d || isDelegationTerminal(d.status)) return false;
    const patched = this.store.patchDelegation(
      d.delegationId,
      d.rowVersion,
      {
        status,
        blockedReason: null,
        completedAt: now,
        ...(ev ? { lastEventId: ev.eventId } : {}),
        resumeState: { ...d.resumeState, completedBy: cause, completedAt: now },
      },
      now,
    );
    if (!patched) return false;
    this.store.cancelPendingWakeups(d.delegationId, cause, now);
    if (status === "done") this.counters.completed += 1;
    this.store.recordTransition({
      delegationId: d.delegationId,
      transitionKey: `${d.delegationId}|${ev?.eventId ?? cause}|${cause}|${status}`,
      cause,
      eventId: ev?.eventId ?? null,
      eventSeq: ev?.seq ?? null,
      fromStatus: d.status,
      toStatus: status,
      detail,
      createdAt: now,
    });
    if (status === "done") {
      // Queued (not sampled) here: the enclosing event transaction may still roll back.
      this.pendingSettlements.push({
        delegationId: d.delegationId,
        projectId: d.projectId,
        toMembershipId: d.toMembershipId,
        cause,
      });
    }
    return true;
  }

  /** Drain committed settlements through the optional ADR-4 sampler; never throws. */
  private drainSettledOutcomes(): void {
    if (this.pendingSettlements.length === 0) return;
    const pending = this.pendingSettlements.splice(0);
    if (!this.onDelegationSettled) return;
    for (const p of pending) {
      try {
        const membership = this.store.getMembershipState(p.toMembershipId);
        this.onDelegationSettled({
          delegationId: p.delegationId,
          projectId: p.projectId,
          botId: membership?.botId ?? null,
          cause: p.cause,
          executionId: `outcome:delegation:${p.delegationId}:done`,
          success: true,
        });
      } catch (err) {
        this.warn(
          `silent outcome sampling for delegation ${p.delegationId} failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  private releaseDepsForFact(fact: DelegationFact, ev: DelegationEventRow, now: string, scopeProjectId?: string): void {
    for (const d of this.store.listDelegations({ nonTerminalOnly: true })) {
      if (d.status !== "queued") continue;
      if (scopeProjectId && d.projectId !== scopeProjectId) continue;
      if (!d.dependsOn.some((dep) => dep.satisfied !== true)) continue;
      const res = satisfyDependencies(d.dependsOn, fact);
      if (!res.changed) continue;
      if (!allDependenciesSatisfied(res.dependencies)) {
        this.store.patchDelegation(d.delegationId, d.rowVersion, { dependsOn: res.dependencies, lastEventId: ev.eventId }, now);
        this.store.recordTransition({
          delegationId: d.delegationId,
          transitionKey: `${d.delegationId}|${ev.eventId}|dependency:${fact.kind}:${fact.ref}:${fact.on}`,
          cause: "dependency_satisfied",
          eventId: ev.eventId,
          eventSeq: ev.seq,
          fromStatus: d.status,
          toStatus: d.status,
          detail: { fact, remaining: res.dependencies.filter((x) => x.satisfied !== true).length },
          createdAt: now,
        });
        continue;
      }
      const patched = this.store.patchDelegation(d.delegationId, d.rowVersion, { dependsOn: res.dependencies }, now);
      if (!patched) continue;
      this.enqueueWake(patched, {
        causeKind: fact.kind === "kr" && fact.on === "submitted" ? "kr_submitted" : "dependency_released",
        targetStatus: "active",
        event: ev,
        note: `${fact.kind}:${fact.ref}@${fact.on}`,
        now,
        eventKey: `dep:${fact.kind}:${fact.ref}:${fact.on}:${ev.eventId}`,
      });
    }
  }

  private enforceKrBinding(krId: string, ev: DelegationEventRow | null, now: string): void {
    const kr = this.store.getKrState(krId);
    for (const d of this.store.listDelegations({ krId, nonTerminalOnly: true })) {
      if (!kr) {
        this.blockDelegation(d, "KR_NOT_FOUND", { now, eventId: ev?.eventId, eventSeq: ev?.seq });
        continue;
      }
      if (kr.projectId !== d.projectId) {
        this.blockDelegation(d, "KR_PROJECT_MISMATCH", { now, eventId: ev?.eventId, eventSeq: ev?.seq });
        continue;
      }
      if (kr.version !== d.krVersion) {
        this.blockDelegation(d, "KR_VERSION_CHANGED", { now, eventId: ev?.eventId, eventSeq: ev?.seq, detail: { boundVersion: d.krVersion, currentVersion: kr.version } });
        continue;
      }
      if (kr.lifecycle === "retired") {
        this.blockDelegation(d, "KR_RETIRED", { now, eventId: ev?.eventId, eventSeq: ev?.seq });
      }
    }
  }

  private enforceAllKrBindings(now: string): void {
    const seen = new Set<string>();
    for (const d of this.store.listDelegations({ nonTerminalOnly: true })) {
      if (!d.krId || seen.has(d.krId)) continue;
      seen.add(d.krId);
      this.store.runInTransaction(() => this.enforceKrBinding(d.krId!, null, now));
    }
  }

  // ── Wakeup delivery ───────────────────────────────────────────────────────────────────────

  private checkWakeGate(ctx: DelegationWakeContext, d: DelegationView): WakeGate {
    if (!ctx.project) return { ok: false, code: "PROJECT_NOT_FOUND", retryable: false };
    if (ctx.project.status !== "active") {
      return { ok: false, code: ctx.project.status === "paused" ? "PROJECT_PAUSED" : "PROJECT_NOT_ACTIVE", retryable: false };
    }
    if (d.krId) {
      if (!ctx.kr) return { ok: false, code: "KR_NOT_FOUND", retryable: false };
      if (ctx.kr.projectId !== d.projectId) return { ok: false, code: "KR_PROJECT_MISMATCH", retryable: false };
      if (ctx.kr.version !== d.krVersion) return { ok: false, code: "KR_VERSION_CHANGED", retryable: false };
      if (ctx.kr.lifecycle === "retired") return { ok: false, code: "KR_RETIRED", retryable: false };
      if (ctx.kr.lifecycle === "achieved") return { ok: false, code: "KR_ALREADY_ACHIEVED", retryable: false };
      if (ctx.kr.lifecycle !== "active" && ctx.kr.lifecycle !== "rework" && ctx.kr.lifecycle !== "pending_acceptance") {
        return { ok: false, code: "KR_NOT_ACTIONABLE", retryable: false };
      }
    }
    if (!ctx.membership) return { ok: false, code: "RESPONSIBLE_MEMBERSHIP_NOT_FOUND", retryable: false };
    if (ctx.membership.status !== "active") return { ok: false, code: "RESPONSIBLE_MEMBERSHIP_INACTIVE", retryable: false };
    if (ctx.membership.projectId !== d.projectId) return { ok: false, code: "RESPONSIBLE_MEMBERSHIP_PROJECT_MISMATCH", retryable: false };
    if (ctx.membership.runtimeNodeId) return { ok: false, code: "RESPONSIBLE_MEMBERSHIP_REMOTE_UNSUPPORTED", retryable: false };
    if (d.streamId && ctx.membership.streamId !== d.streamId) return { ok: false, code: "RESPONSIBLE_MEMBERSHIP_STREAM_MISMATCH", retryable: false };
    if (!d.toSessionUid) return { ok: false, code: "NO_RESPONSIBLE_SESSION", retryable: false };
    if (ctx.membership.sessionUid !== d.toSessionUid) return { ok: false, code: "RESPONSIBLE_SESSION_CHANGED", retryable: false };
    if (!ctx.session) return { ok: false, code: "RESPONSIBLE_SESSION_NOT_FOUND", retryable: false };
    if (ctx.session.botId !== ctx.membership.botId) return { ok: false, code: "RESPONSIBLE_SESSION_BOT_MISMATCH", retryable: false };
    if (ctx.session.host !== "dsh") return { ok: false, code: "RESPONSIBLE_SESSION_HOST_UNSUPPORTED", retryable: false };
    if (ctx.session.status === "closed" || ctx.session.status === "lost") return { ok: false, code: "RESPONSIBLE_SESSION_OFFLINE", retryable: true };
    if (!asStr(ctx.session.hostSessionId)) return { ok: false, code: "NO_BOUND_SESSION", retryable: false };
    return { ok: true, hostSessionId: ctx.session.hostSessionId };
  }

  private async deliverDueWakeups(now: string): Promise<boolean> {
    let any = false;
    for (let i = 0; i < this.maxWakeupsPerTick; i += 1) {
      if (this.disposed) break;
      const w = this.store.claimNextWakeup(now);
      if (!w) break;
      any = true;
      await this.deliverClaimedWakeup(w, now);
    }
    return any;
  }

  private async deliverClaimedWakeup(w: DelegationWakeupView, now: string): Promise<void> {
    const d = this.store.getDelegation(w.delegationId);
    if (!d || isDelegationTerminal(d.status)) {
      this.store.updateWakeup(w.wakeupId, { status: "cancelled", reason: d ? `delegation_terminal:${d.status}` : "delegation_missing" }, now);
      return;
    }
    // 1) per-delegation automatic follow-up cap
    if (d.attempts >= d.maxAutoFollowups) {
      this.blockDelegation(d, "MAX_FOLLOWUPS_REACHED", { now, wakeupId: w.wakeupId, eventId: w.causeEventId, detail: { attempts: d.attempts, maxAutoFollowups: d.maxAutoFollowups } });
      return;
    }
    // 2) optional budget cap (missing/unusable budget fails closed)
    if (d.budgetRef) {
      const b = this.store.getBudget(d.budgetRef);
      if (!b) {
        this.blockDelegation(d, "BUDGET_REF_NOT_FOUND", { now, wakeupId: w.wakeupId, eventId: w.causeEventId, detail: { budgetRef: d.budgetRef } });
        return;
      }
      if (b.usedFollowups >= b.maxFollowups) {
        this.blockDelegation(d, "BUDGET_EXHAUSTED", { now, wakeupId: w.wakeupId, eventId: w.causeEventId, detail: { budgetRef: d.budgetRef } });
        return;
      }
    }
    // 3) live binding gates (project / KR version / membership / seat / session)
    const ctx = this.store.getDelegationContext(d.delegationId);
    if (!ctx) {
      this.blockDelegation(d, "DELEGATION_CONTEXT_MISSING", { now, wakeupId: w.wakeupId, eventId: w.causeEventId });
      return;
    }
    const gate = this.checkWakeGate(ctx, d);
    if (!gate.ok) {
      if (gate.retryable) {
        this.handleRetryableWakeFailure(w, d, gate.code, now);
      } else {
        this.blockDelegation(d, gate.code, { now, wakeupId: w.wakeupId, eventId: w.causeEventId, detail: { boundSessionUid: d.toSessionUid, actualSessionUid: ctx.membership?.sessionUid ?? null } });
      }
      return;
    }
    // 4) persist the exact prompt on the wakeup slot (crash recovery re-delivers identical text)
    let text = typeof w.prompt.text === "string" && w.prompt.text.trim().length > 0 ? w.prompt.text : "";
    if (!text) {
      text = buildDelegationWakePrompt({
        delegation: d,
        causeKind: w.causeKind,
        causeEventId: w.causeEventId,
        projectKey: ctx.project?.key ?? null,
        projectName: ctx.project?.name ?? null,
        note: typeof w.prompt.note === "string" ? w.prompt.note : undefined,
      });
      this.store.updateWakeup(w.wakeupId, { prompt: { ...w.prompt, text, causeKind: w.causeKind } }, now);
    }
    const requestId = `dlg-${w.wakeupId}`;
    let res: DelegationPromptResult;
    try {
      res = await this.promptSession({ hostSessionId: gate.hostSessionId, text, requestId, mode: "queue" });
    } catch (err) {
      res = { ok: false, status: "failed", code: "PROMPT_EXCEPTION", reason: err instanceof Error ? err.message : String(err) };
    }
    if (this.disposed) {
      // Shutdown mid-flight: do not count it as delivered; the wake stays pending for the next boot
      // (only reachable when the prompt call was rejected before admission, e.g. DISPATCHER_DISPOSED).
      if (!res.ok) {
        this.store.updateWakeup(w.wakeupId, { status: "pending", tries: Math.max(0, w.tries - 1), nextAttemptAt: null, reason: res.code ?? "disposed" }, now);
      } else {
        this.store.updateWakeup(w.wakeupId, { status: "dispatched", requestId: res.requestId ?? requestId, reason: "" }, now);
      }
      return;
    }
    if (res.ok) {
      const fresh = this.store.getDelegation(d.delegationId);
      if (!fresh || isDelegationTerminal(fresh.status)) {
        this.store.updateWakeup(w.wakeupId, { status: "dispatched", requestId: res.requestId ?? requestId }, now);
        return;
      }
      const budgetOk = fresh.budgetRef ? this.store.consumeBudget(fresh.budgetRef, now) : true;
      if (!budgetOk) {
        this.blockDelegation(fresh, "BUDGET_EXHAUSTED", { now, wakeupId: w.wakeupId, eventId: w.causeEventId, detail: { budgetRef: fresh.budgetRef } });
        return;
      }
      const attempts = fresh.attempts + 1;
      this.store.patchDelegation(
        fresh.delegationId,
        fresh.rowVersion,
        {
          attempts,
          ...(w.causeEventId ? { lastEventId: w.causeEventId } : {}),
          resumeState: {
            ...fresh.resumeState,
            lastFollowupAt: now,
            lastWakeupId: w.wakeupId,
            lastWakeupCause: w.causeKind,
            lastFollowupRequestId: res.requestId ?? requestId,
          },
        },
        now,
      );
      this.store.updateWakeup(w.wakeupId, { status: "dispatched", requestId: res.requestId ?? requestId, reason: "" }, now);
      this.counters.wakeupsDelivered += 1;
      this.store.recordTransition({
        delegationId: fresh.delegationId,
        transitionKey: `${fresh.delegationId}|dispatched|${w.wakeupId}`,
        cause: "followup_dispatched",
        eventId: w.causeEventId,
        eventSeq: w.causeEventSeq,
        fromStatus: fresh.status,
        toStatus: fresh.status,
        detail: { wakeupId: w.wakeupId, attempts, causeKind: w.causeKind, requestId: res.requestId ?? requestId },
        createdAt: now,
      });
      this.emitEvent({
        type: "delegation.followup_dispatched",
        actor: { kind: "plugin", id: "delegation-coordinator" },
        subject: { kind: "delegation", id: fresh.delegationId },
        payload: {
          projectId: fresh.projectId,
          delegationId: fresh.delegationId,
          wakeupId: w.wakeupId,
          causeKind: w.causeKind,
          attempts,
          requestId: res.requestId ?? requestId,
          hostSessionId: gate.hostSessionId,
          toMembershipId: fresh.toMembershipId,
          toSessionUid: fresh.toSessionUid,
        },
        refs: [{ kind: "project", id: fresh.projectId }, { kind: "delegation", id: fresh.delegationId }],
        traceId: nextId("trace"),
      });
      return;
    }
    // Failure: decide retryable vs terminal. Never flip the ledger to "woke up" on a failed prompt.
    const code = res.code ?? "PROMPT_FAILED";
    if (code === "DISPATCHER_DISPOSED") {
      this.store.updateWakeup(w.wakeupId, { status: "pending", tries: Math.max(0, w.tries - 1), nextAttemptAt: null, reason: code }, now);
      return;
    }
    if (RETRYABLE_PROMPT_CODES.has(code)) {
      this.handleRetryableWakeFailure(w, d, code, now);
      return;
    }
    this.store.updateWakeup(w.wakeupId, { status: "failed", reason: code, requestId: res.requestId ?? w.requestId }, now);
    this.counters.wakeupsFailed += 1;
    this.blockDelegation(d, `WAKEUP_FAILED:${code}`, { now, eventId: w.causeEventId, detail: { promptCode: code, promptReason: res.reason ?? "" } });
  }

  private handleRetryableWakeFailure(w: DelegationWakeupView, d: DelegationView, code: string, now: string): void {
    if (w.tries >= this.maxDeliveryTries) {
      this.store.updateWakeup(w.wakeupId, { status: "failed", reason: `${code} (delivery tries exhausted)` }, now);
      this.counters.wakeupsFailed += 1;
      this.blockDelegation(d, `WAKEUP_FAILED:${code}`, { now, eventId: w.causeEventId, detail: { promptCode: code, tries: w.tries } });
      return;
    }
    const delay = this.retryBackoffMs * Math.max(1, w.tries);
    const nextAt = new Date(new Date(now).getTime() + delay).toISOString();
    this.store.updateWakeup(w.wakeupId, { status: "pending", reason: code, nextAttemptAt: nextAt }, now);
  }
}
