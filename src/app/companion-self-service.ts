/**
 * Owner-only Companion self-revision service (Gate1 P1-1).
 *
 * Trust boundary: the host route authenticates the owner before calling this service. The
 * service never reads an actor/ownerId from a request body; every SelfStore and capability
 * store call uses the fixed bound actor `{ kind: "owner", id: "owner" }`.
 *
 * Two-step owner write flow (no new migration or action whitelist entry):
 *   1. POST /companion/self/drafts creates an inert owner draft via createOwnerRevision(activate:false).
 *   2. POST /companion/self/capabilities/issue mints a short-lived, single-use capability bound
 *      to one exact action + revision id + binding revision (row version, head, active state).
 *   3. POST /companion/self/capabilities/act consumes that capability first, then re-checks the
 *      current binding and applies the bounded transition through CompanionSelfStore.
 *
 * A failed consume changes nothing. A successful consume followed by a stale-state/domain
 * failure never rolls the capability back: it is spent and the owner must confirm again.
 * Companion proposals are created by the companion side directly on CompanionSelfStore; this
 * owner service only approves/rejects already-pending proposals and never writes a proposal
 * on the companion's behalf.
 */
import { sha256Hex } from "../domain/hashing.ts";
import {
  COMPANION_SELF_FIELD_LIMITS,
  CompanionSelfError,
  type CompanionIdentity,
  type CompanionSelfActor,
  type CompanionSelfContent,
  type CompanionSelfEffective,
  type CompanionSelfRevision,
} from "../domain/companion-self.ts";
import {
  CompanionActionCapabilityError,
  type CompanionActionCapability,
  type CompanionActionRevision,
  type CompanionActionTrustedOwner,
} from "../domain/companion-action.ts";
import { errResult, okResult, type DomainResult } from "../domain/types.ts";
import type { CompanionSelfStore } from "../storage/companion-self-store.ts";
import type { CompanionActionCapabilityStore } from "../storage/companion-action-store.ts";

/** Runtime + user-facing service owner id is fixed; there is no caller-selectable owner id. */
export const COMPANION_SELF_SERVICE_OWNER_ID = "owner" as const;

/**
 * Subset of the existing closed Companion action whitelist that this service may issue.
 * No "create", generic action or permission capability is introduced; draft creation is
 * inert and never changes the active self without one of these consumed capabilities.
 */
export const COMPANION_SELF_CAPABILITY_ACTIONS = Object.freeze([
  "self_revision.activate",
  "self_revision.propose_approve",
  "self_revision.reject",
  "self_revision.rollback",
] as const);

export type CompanionSelfCapabilityAction = (typeof COMPANION_SELF_CAPABILITY_ACTIONS)[number];

export function isCompanionSelfCapabilityAction(value: unknown): value is CompanionSelfCapabilityAction {
  return typeof value === "string"
    && (COMPANION_SELF_CAPABILITY_ACTIONS as readonly string[]).includes(value);
}

export interface CompanionSelfServiceOptions {
  readonly selfStore: CompanionSelfStore;
  readonly actionStore: CompanionActionCapabilityStore;
  /** Must be the literal "owner" and agree with both stores' bound owner id. */
  readonly ownerId: string;
}

export interface CompanionSelfSnapshot {
  readonly identity: CompanionIdentity;
  readonly constitution: ReturnType<CompanionSelfStore["getConstitution"]>;
  readonly activeRevision: CompanionSelfRevision | null;
  readonly activeRevisionId: string | null;
  readonly activeVersion: number | null;
  readonly headRevision: number;
  readonly effective: CompanionSelfEffective;
  readonly revisions: readonly CompanionSelfRevision[];
  readonly pendingDrafts: readonly CompanionSelfRevision[];
  readonly pendingProposals: readonly CompanionSelfRevision[];
  /** Ids with an append-only source taint; their status is unchanged and still shown below. */
  readonly taintedRevisionIds: readonly string[];
  readonly capabilities: readonly CompanionSelfCapabilityAction[];
  readonly fieldLimits: typeof COMPANION_SELF_FIELD_LIMITS;
}

export interface IssuedCompanionSelfCapability {
  readonly capabilityId: string;
  /** Plaintext returned exactly once by issue; never persisted, listed or logged. */
  readonly token: string;
  readonly expiresAt: string;
  readonly action: CompanionSelfCapabilityAction;
  readonly target: Readonly<{
    readonly kind: "self_revision";
    readonly id: string;
    /** Opaque single-use binding revision; send it back verbatim as targetRevision to act. */
    readonly revision: string;
  }>;
}

export interface CompanionSelfActResult {
  readonly capabilityId: string;
  readonly action: CompanionSelfCapabilityAction;
  readonly revision: CompanionSelfRevision;
}

const SAFE_MESSAGES: Readonly<Record<string, string>> = Object.freeze({
  SELF_INVALID: "提交内容不符合要求。",
  SELF_FORBIDDEN: "当前身份无权执行此操作。",
  SELF_NOT_FOUND: "该自我修订版本不存在。",
  SELF_CONFLICT: "版本或生效状态已变化，请刷新后重新确认。",
  SELF_TAINTED: "该自我修订引用的来源已被遗忘，不能生效。",
  SELF_STORAGE_FAILED: "自我修订暂时无法保存，请稍后重试。",
  CAPABILITY_INVALID: "确认请求无效。",
  CAPABILITY_FORBIDDEN: "无权使用该确认。",
  CAPABILITY_NOT_FOUND: "确认无效或已失效，请重新确认。",
  CAPABILITY_ACTION_MISMATCH: "该确认不适用于此操作。",
  CAPABILITY_TARGET_MISMATCH: "该确认不适用于此版本。",
  CAPABILITY_EXPIRED: "确认已过期，请重新确认。",
  CAPABILITY_REVOKED: "确认已撤销，请重新确认。",
  CAPABILITY_ALREADY_USED: "该确认已使用，不能重放。",
  CAPABILITY_CONFLICT: "确认状态已变化，请重试。",
  CAPABILITY_STORAGE_FAILED: "确认服务暂时不可用，请稍后重试。",
  COMPANION_SELF_DISABLED: "自我修订功能未启用。",
  COMPANION_SELF_ERROR: "此次自我档案操作未完成，请稍后重试。",
});

/** Fixed, content-free message for a service/store error code (never raw storage text). */
export function companionSelfErrorMessage(code: string): string {
  return SAFE_MESSAGES[code] ?? SAFE_MESSAGES.COMPANION_SELF_ERROR!;
}

/** HTTP status mapping for service/store error codes: 400/403/404/409/410/500. */
export function companionSelfErrorStatus(code: string): number {
  switch (code) {
    case "SELF_INVALID":
    case "CAPABILITY_INVALID":
      return 400;
    case "SELF_FORBIDDEN":
    case "CAPABILITY_FORBIDDEN":
    case "CAPABILITY_NOT_FOUND":
    case "CAPABILITY_ACTION_MISMATCH":
    case "CAPABILITY_TARGET_MISMATCH":
      return 403;
    case "SELF_NOT_FOUND":
    case "COMPANION_SELF_DISABLED":
      return 404;
    case "SELF_CONFLICT":
    case "SELF_TAINTED":
    case "CAPABILITY_CONFLICT":
      return 409;
    case "CAPABILITY_EXPIRED":
    case "CAPABILITY_REVOKED":
    case "CAPABILITY_ALREADY_USED":
      return 410;
    default:
      return 500;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function onlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function errorResult<T>(code: string): DomainResult<T> {
  return errResult<T>(code, companionSelfErrorMessage(code));
}

function codeFromThrown(error: unknown): string {
  if (error instanceof CompanionSelfError) return error.code;
  if (error instanceof CompanionActionCapabilityError) return error.code;
  return "SELF_STORAGE_FAILED";
}

export class CompanionSelfService {
  private readonly selfStore: CompanionSelfStore;
  private readonly actionStore: CompanionActionCapabilityStore;
  private readonly ownerId: typeof COMPANION_SELF_SERVICE_OWNER_ID;
  private readonly ownerActor: CompanionSelfActor;
  private readonly trustedOwner: CompanionActionTrustedOwner;

  constructor(options: CompanionSelfServiceOptions) {
    if (!options || typeof options !== "object") throw new Error("CompanionSelfService options 缺失");
    if (options.ownerId !== COMPANION_SELF_SERVICE_OWNER_ID) {
      throw new Error("CompanionSelfService 仅绑定受信 owner=owner，不接受其他主人身份");
    }
    if (options.selfStore.getIdentity().ownerId !== options.ownerId) {
      throw new Error("CompanionSelfStore 绑定的主人与自我修订服务不一致");
    }
    if (options.actionStore.getOwnerId() !== options.ownerId) {
      throw new Error("CompanionActionCapabilityStore 绑定的主人与自我修订服务不一致");
    }
    this.selfStore = options.selfStore;
    this.actionStore = options.actionStore;
    this.ownerId = options.ownerId;
    this.ownerActor = Object.freeze({ kind: "owner", id: this.ownerId });
    this.trustedOwner = Object.freeze({ kind: "owner", ownerId: this.ownerId });
  }

  /** Safe read projection. Never includes capability tokens, token hashes or action audit rows. */
  snapshot(): CompanionSelfSnapshot {
    const revisions = this.selfStore.list({ limit: 500 });
    const active = this.selfStore.getActive();
    return {
      identity: this.selfStore.getIdentity(),
      constitution: this.selfStore.getConstitution(),
      activeRevision: active,
      activeRevisionId: active ? active.id : null,
      activeVersion: active ? active.version : null,
      headRevision: this.selfStore.getHeadRevision(),
      effective: this.selfStore.effectiveFallback(),
      revisions,
      pendingDrafts: revisions.filter((revision) => revision.status === "draft"),
      pendingProposals: revisions.filter((revision) => revision.status === "proposed"),
      taintedRevisionIds: this.selfStore.listTainted().map((entry) => entry.revisionId),
      capabilities: [...COMPANION_SELF_CAPABILITY_ACTIONS],
      fieldLimits: COMPANION_SELF_FIELD_LIMITS,
    };
  }

  /**
   * Owner gesture step 1: create an inert owner draft. Always activate:false; unknown root
   * fields (notably actor/ownerId/activate) are rejected instead of silently ignored.
   */
  createOwnerDraft(raw: unknown): DomainResult<CompanionSelfRevision> {
    try {
      if (!isPlainRecord(raw) || !onlyKeys(raw, ["content", "expectedHeadRevision", "note"])) {
        return errorResult("SELF_INVALID");
      }
      if (!isNonNegativeSafeInteger(raw.expectedHeadRevision)) return errorResult("SELF_INVALID");
      if (raw.note !== undefined && raw.note !== null && typeof raw.note !== "string") {
        return errorResult("SELF_INVALID");
      }
      const result = this.selfStore.createOwnerRevision({
        actor: this.ownerActor,
        expectedHeadRevision: raw.expectedHeadRevision,
        activate: false,
        content: raw.content as CompanionSelfContent,
        ...(raw.note !== undefined ? { note: raw.note as string | null } : {}),
      });
      if (!result.ok) return errorResult(result.code);
      return okResult(result.data);
    } catch (error) {
      return errorResult(codeFromThrown(error));
    }
  }

  /**
   * Owner gesture step 2: mint a capability bound to one exact self-revision transition.
   * `targetRevision` is the observed CAS value: row.version for activate/approve/reject, or
   * the current head revision for rollback. The returned token is one-time and expires in
   * [1, 300] seconds (default 120); it is safe to return only in this issue response.
   */
  issueCapability(raw: unknown): DomainResult<IssuedCompanionSelfCapability> {
    try {
      if (!isPlainRecord(raw) || !onlyKeys(raw, ["action", "targetId", "targetRevision", "ttlSeconds"])) {
        return errorResult("CAPABILITY_INVALID");
      }
      if (!isCompanionSelfCapabilityAction(raw.action)) return errorResult("CAPABILITY_INVALID");
      if (typeof raw.targetId !== "string" || raw.targetId.length === 0) return errorResult("SELF_INVALID");
      if (!isPositiveSafeInteger(raw.targetRevision)) return errorResult("SELF_INVALID");
      if (raw.ttlSeconds !== undefined) {
        if (
          typeof raw.ttlSeconds !== "number"
          || !Number.isSafeInteger(raw.ttlSeconds)
          || raw.ttlSeconds < 1
          || raw.ttlSeconds > 300
        ) {
          return errorResult("CAPABILITY_INVALID");
        }
      }

      const row = this.selfStore.getRevision(raw.targetId);
      if (!row) return errorResult("SELF_NOT_FOUND");
      const head = this.selfStore.getHeadRevision();
      const active = this.selfStore.getActive();

      const expectedRevision = raw.action === "self_revision.rollback" ? head : row.version;
      if (raw.targetRevision !== expectedRevision) return errorResult("SELF_CONFLICT");
      const statusAllowed = raw.action === "self_revision.activate"
        ? row.status === "draft"
        : raw.action === "self_revision.rollback"
          ? row.status === "retired"
          : row.status === "proposed";
      if (!statusAllowed) return errorResult("SELF_CONFLICT");

      const bindingRevision = this.bindingRevision(row, head, active);
      const issued = this.actionStore.issue({
        actor: this.trustedOwner,
        action: raw.action as CompanionActionCapability,
        target: { kind: "self_revision", id: row.id, revision: bindingRevision },
        ...(raw.ttlSeconds !== undefined ? { ttlSeconds: raw.ttlSeconds as number } : {}),
      });
      if (!issued.ok) return errorResult(issued.code);
      return okResult({
        capabilityId: issued.data.capabilityId,
        token: issued.data.token,
        expiresAt: issued.data.expiresAt,
        action: raw.action,
        target: { kind: "self_revision", id: row.id, revision: bindingRevision },
      });
    } catch (error) {
      return errorResult(codeFromThrown(error));
    }
  }

  /**
   * Owner gesture step 3: consume the capability for the exact action/target/binding, then
   * apply. The consume is the atomic single-use gate; any later failure leaves the revision
   * unchanged and the capability spent until it expires.
   */
  act(raw: unknown): DomainResult<CompanionSelfActResult> {
    let consumed: ReturnType<CompanionActionCapabilityStore["consume"]>;
    let action: CompanionSelfCapabilityAction;
    let targetId: string;
    let note: string | null | undefined;
    try {
      if (!isPlainRecord(raw) || !onlyKeys(raw, ["capabilityToken", "action", "targetId", "targetRevision", "note"])) {
        return errorResult("SELF_INVALID");
      }
      if (typeof raw.capabilityToken !== "string" || raw.capabilityToken.length === 0) {
        return errorResult("CAPABILITY_INVALID");
      }
      if (!isCompanionSelfCapabilityAction(raw.action)) return errorResult("CAPABILITY_INVALID");
      action = raw.action;
      if (typeof raw.targetId !== "string" || raw.targetId.length === 0) return errorResult("SELF_INVALID");
      targetId = raw.targetId;
      if (
        !(typeof raw.targetRevision === "string" && raw.targetRevision.length > 0)
        && !isPositiveSafeInteger(raw.targetRevision)
      ) {
        return errorResult("SELF_INVALID");
      }
      if (raw.note !== undefined && raw.note !== null && typeof raw.note !== "string") {
        return errorResult("SELF_INVALID");
      }
      note = raw.note as string | null | undefined;
      consumed = this.actionStore.consume(raw.capabilityToken, {
        action: action as CompanionActionCapability,
        target: { kind: "self_revision", id: targetId },
        targetRevision: raw.targetRevision as CompanionActionRevision,
      });
      if (!consumed.ok) return errorResult(consumed.code);
    } catch (error) {
      return errorResult(codeFromThrown(error));
    }

    try {
      const row = this.selfStore.getRevision(targetId);
      if (!row) return errorResult("SELF_NOT_FOUND");
      const head = this.selfStore.getHeadRevision();
      const active = this.selfStore.getActive();
      if (this.bindingRevision(row, head, active) !== consumed.data.target.revision) {
        return errorResult("SELF_CONFLICT");
      }
      const expectedActiveRevisionId = active ? active.id : null;
      if (action === "self_revision.activate") {
        if (row.status !== "draft") return errorResult("SELF_CONFLICT");
        const applied = this.selfStore.activate({
          actor: this.ownerActor,
          revisionId: row.id,
          expectedVersion: row.version,
          expectedActiveRevisionId,
          ...(note !== undefined ? { note } : {}),
        });
        return this.finishAct(applied, consumed.data.id, action);
      }
      if (action === "self_revision.propose_approve") {
        if (row.status !== "proposed") return errorResult("SELF_CONFLICT");
        const applied = this.selfStore.reviewProposal({
          actor: this.ownerActor,
          revisionId: row.id,
          decision: "approve",
          expectedVersion: row.version,
          expectedActiveRevisionId,
          ...(note !== undefined ? { note } : {}),
        });
        return this.finishAct(applied, consumed.data.id, action);
      }
      if (action === "self_revision.reject") {
        if (row.status !== "proposed") return errorResult("SELF_CONFLICT");
        const applied = this.selfStore.reviewProposal({
          actor: this.ownerActor,
          revisionId: row.id,
          decision: "reject",
          expectedVersion: row.version,
          expectedActiveRevisionId,
          ...(note !== undefined ? { note } : {}),
        });
        return this.finishAct(applied, consumed.data.id, action);
      }
      if (row.status !== "retired") return errorResult("SELF_CONFLICT");
      const applied = this.selfStore.rollback({
        actor: this.ownerActor,
        targetRevisionId: row.id,
        expectedHeadRevision: head,
        expectedActiveRevisionId,
        ...(note !== undefined ? { note } : {}),
      });
      return this.finishAct(applied, consumed.data.id, action);
    } catch (error) {
      return errorResult(codeFromThrown(error));
    }
  }

  private finishAct(
    applied: DomainResult<CompanionSelfRevision>,
    capabilityId: string,
    action: CompanionSelfCapabilityAction,
  ): DomainResult<CompanionSelfActResult> {
    if (!applied.ok) return errorResult(applied.code);
    return okResult({ capabilityId, action, revision: applied.data });
  }

  /**
   * State-sensitive binding: row version + head + active revision digest. A capability issued
   * before ANY self-revision state change cannot be applied to the new state, even when the
   * target row itself was not modified (e.g. another revision became active).
   */
  private bindingRevision(
    row: CompanionSelfRevision,
    head: number,
    active: CompanionSelfRevision | null,
  ): string {
    const activeDigest = sha256Hex(
      active ? `${active.id}@${String(active.version)}@${active.status}` : "none",
    ).slice(0, 16);
    return `sr1.${row.status}.${String(row.version)}.${String(head)}.${activeDigest}`;
  }
}
