/**
 * Owner-only Companion core-memory service (Phase2 P2).
 *
 * Trust boundary: the host routes authenticate the owner (`peer.principal.kind === "owner"`)
 * before calling this service. The service never reads an actor/ownerId/time from a request
 * body; every store call runs against the fixed host-bound owner id `"owner"` and the store
 * binding persisted on first open.
 *
 * - Owner create / replace / retire are direct trusted owner gestures (the route is the
 *   authenticated owner surface). They never accept caller-supplied author, approval, status,
 *   version, id or timestamp fields.
 * - Reviewing a Companion proposal is a two-step one-time confirmation built on the existing
 *   `CompanionActionCapabilityStore` (no migration, no widened whitelist):
 *     issue -> short-lived capability for `proposal.confirm` / `proposal.dismiss`,
 *              target.kind=`proposal`, target.id=proposal id, target.revision=state digest
 *     act   -> consume that capability first (single-use gate), re-check the current state
 *              digest, then approve/reject through `CompanionCoreMemoryStore`.
 *   The digest binds the proposal row status/version, the whole active set and the optional
 *   active row to replace, so a capability issued before any relevant change cannot apply.
 *
 * Error results always carry fixed content-free messages; raw store/SQL text, tokens and token
 * hashes are never returned. Only `issueCapability` returns a plaintext token (once).
 */
import { sha256Hex } from "../domain/hashing.ts";
import {
  COMPANION_CORE_MEMORY_LIMITS,
  type CompanionCoreMemoryAuthorKind,
  type CompanionCoreMemoryCategory,
  type CompanionCoreMemoryEntry,
  type CompanionCoreMemoryStatus,
} from "../domain/companion-core-memory.ts";
import {
  CompanionActionCapabilityError,
  type CompanionActionCapability,
  type CompanionActionCapabilityView,
  type CompanionActionTrustedOwner,
} from "../domain/companion-action.ts";
import { errResult, okResult, type DomainResult } from "../domain/types.ts";
import type { CompanionCoreMemoryStore } from "../storage/companion-core-memory-store.ts";
import type { CompanionActionCapabilityStore } from "../storage/companion-action-store.ts";

/** Runtime + user-facing service owner id is fixed; there is no caller-selectable owner id. */
export const COMPANION_CORE_MEMORY_SERVICE_OWNER_ID = "owner" as const;

/**
 * Subset of the existing closed Companion action whitelist this service may issue. No action
 * outside these two (in particular no self_revision.* or generic action) is accepted here.
 */
export const COMPANION_CORE_MEMORY_CAPABILITY_ACTIONS = Object.freeze([
  "proposal.confirm",
  "proposal.dismiss",
] as const);

export type CompanionCoreMemoryCapabilityAction = (typeof COMPANION_CORE_MEMORY_CAPABILITY_ACTIONS)[number];

export function isCompanionCoreMemoryCapabilityAction(
  value: unknown,
): value is CompanionCoreMemoryCapabilityAction {
  return typeof value === "string"
    && (COMPANION_CORE_MEMORY_CAPABILITY_ACTIONS as readonly string[]).includes(value);
}

/** History pagination accepted by the owner GET route. */
export const COMPANION_CORE_MEMORY_HISTORY_PAGE = Object.freeze({
  defaultLimit: 50,
  maxLimit: 100,
  maxOffset: 1_000_000,
} as const);

export interface CompanionCoreMemoryServiceOptions {
  readonly coreStore: CompanionCoreMemoryStore;
  readonly actionStore: CompanionActionCapabilityStore;
  /** Must be the literal "owner" and agree with both stores' bound owner id. */
  readonly ownerId: string;
}

/** Explicit safe projection of a stored entry: no ownerId, no internal row/audit columns. */
export interface CompanionCoreMemoryEntryView {
  readonly id: string;
  readonly category: CompanionCoreMemoryCategory;
  readonly text: string;
  readonly sourceRefs: readonly string[];
  readonly authorKind: CompanionCoreMemoryAuthorKind;
  readonly proposedBy: string;
  readonly approvedBy: string | null;
  readonly status: CompanionCoreMemoryStatus;
  readonly version: number;
  readonly supersedesId: string | null;
  readonly decisionNote: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly activatedAt: string | null;
  readonly retiredAt: string | null;
}

export interface CompanionCoreMemoryUsed {
  readonly activeEntries: number;
  readonly activeChars: number;
  readonly pendingProposals: number;
}

export interface CompanionCoreMemoryLimitsView {
  readonly textMaxChars: number;
  readonly maxActiveEntries: number;
  readonly maxActiveTextChars: number;
  readonly maxPendingProposals: number;
  readonly maxSourceRefs: number;
  readonly maxSourceRefChars: number;
  readonly maxDecisionNoteChars: number;
  readonly maxPageSize: number;
  readonly maxHistoryPageSize: number;
  readonly used: CompanionCoreMemoryUsed;
}

export interface CompanionCoreMemoryBindingView {
  readonly ownerId: string;
  readonly companionId: string;
  readonly boundAt: string;
}

export interface CompanionCoreMemoryHistoryPageInfo {
  readonly limit: number;
  readonly offset: number;
  readonly total: number;
  readonly hasMore: boolean;
}

export interface CompanionCoreMemorySnapshot {
  readonly active: readonly CompanionCoreMemoryEntryView[];
  readonly pending: readonly CompanionCoreMemoryEntryView[];
  /** Terminal rows only (retired / rejected / withdrawn), newest first. */
  readonly history: readonly CompanionCoreMemoryEntryView[];
  readonly historyPage: CompanionCoreMemoryHistoryPageInfo;
  readonly limits: CompanionCoreMemoryLimitsView;
  readonly binding: CompanionCoreMemoryBindingView;
}

export interface IssuedCompanionCoreMemoryCapability {
  readonly capabilityId: string;
  /** Plaintext returned exactly once by issue; never persisted in plaintext, listed or logged. */
  readonly token: string;
  readonly expiresAt: string;
  readonly action: CompanionCoreMemoryCapabilityAction;
  readonly target: Readonly<{
    readonly kind: "proposal";
    readonly id: string;
    /** Opaque single-use binding digest; send it back verbatim as targetRevision to act. */
    readonly revision: string;
  }>;
}

export interface CompanionCoreMemoryActResult {
  readonly capabilityId: string;
  readonly action: CompanionCoreMemoryCapabilityAction;
  readonly entry: CompanionCoreMemoryEntryView;
}

const SAFE_MESSAGES: Readonly<Record<string, string>> = Object.freeze({
  CORE_MEMORY_INVALID: "提交的核心记忆内容不符合要求。",
  CORE_MEMORY_FORBIDDEN: "当前身份无权执行此操作，或提交了不能由你指定的字段。",
  CORE_MEMORY_NOT_FOUND: "指定的核心记忆不存在。",
  CORE_MEMORY_CONFLICT: "记忆状态或版本已变化，请刷新后重试。",
  CORE_MEMORY_QUOTA_EXCEEDED: "核心记忆已达数量或字数上限，请先退役或替换已有条目。",
  CORE_MEMORY_STORAGE_FAILED: "核心记忆暂时无法保存，请稍后重试。",
  CAPABILITY_INVALID: "确认请求无效。",
  CAPABILITY_FORBIDDEN: "无权使用该确认。",
  CAPABILITY_NOT_FOUND: "确认无效或已失效，请重新确认。",
  CAPABILITY_ACTION_MISMATCH: "该确认不适用于此操作。",
  CAPABILITY_TARGET_MISMATCH: "该确认不适用于这条提议或当前记忆状态。",
  CAPABILITY_EXPIRED: "确认已过期，请重新确认。",
  CAPABILITY_REVOKED: "确认已撤销，请重新确认。",
  CAPABILITY_ALREADY_USED: "该确认已使用，不能重复提交。",
  CAPABILITY_CONFLICT: "确认状态已变化，请重试。",
  CAPABILITY_STORAGE_FAILED: "确认服务暂时不可用，请稍后重试。",
  COMPANION_CORE_MEMORY_DISABLED: "核心记忆功能未启用。",
  COMPANION_CORE_MEMORY_ERROR: "此次核心记忆操作未完成，请稍后重试。",
});

/** Fixed, content-free message for a service/store/capability error code (never raw text). */
export function companionCoreMemoryErrorMessage(code: string): string {
  return SAFE_MESSAGES[code] ?? SAFE_MESSAGES.COMPANION_CORE_MEMORY_ERROR!;
}

/** HTTP status mapping: 400/403/404/409/410/500. */
export function companionCoreMemoryErrorStatus(code: string): number {
  switch (code) {
    case "CORE_MEMORY_INVALID":
    case "CAPABILITY_INVALID":
      return 400;
    case "CORE_MEMORY_FORBIDDEN":
    case "CAPABILITY_FORBIDDEN":
    case "CAPABILITY_NOT_FOUND":
    case "CAPABILITY_ACTION_MISMATCH":
    case "CAPABILITY_TARGET_MISMATCH":
      return 403;
    case "CORE_MEMORY_NOT_FOUND":
    case "COMPANION_CORE_MEMORY_DISABLED":
      return 404;
    case "CORE_MEMORY_CONFLICT":
    case "CORE_MEMORY_QUOTA_EXCEEDED":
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

/** Fields that choose identity, authorship, approval, state or time — never caller input. */
const FORGED_AUTHORITY_KEYS: ReadonlySet<string> = new Set([
  "actor", "role", "author", "authorKind", "author_kind", "proposedBy", "proposed_by", "id",
  "approvedBy", "approved_by", "ownerId", "owner_id", "status", "version", "createdAt",
  "created_at", "updatedAt", "updated_at", "activatedAt", "activated_at", "retiredAt",
  "retired_at", "decisionNote", "decision_note", "now",
]);

const LIMITS = COMPANION_CORE_MEMORY_LIMITS;
const PAGE = COMPANION_CORE_MEMORY_HISTORY_PAGE;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function codePointLength(value: string): number {
  let count = 0;
  for (const _ of value) count += 1;
  return count;
}

function fail<T = never>(code: string): DomainResult<T> {
  return errResult<T>(code, companionCoreMemoryErrorMessage(code));
}

function codeFromThrown(error: unknown): string {
  if (error instanceof CompanionActionCapabilityError) return error.code;
  const code = (error as { readonly code?: unknown } | null)?.code;
  if (typeof code === "string" && code in SAFE_MESSAGES) return code;
  return "CORE_MEMORY_STORAGE_FAILED";
}

function toView(entry: CompanionCoreMemoryEntry): CompanionCoreMemoryEntryView {
  return {
    id: entry.id,
    category: entry.category,
    text: entry.text,
    sourceRefs: [...entry.sourceRefs],
    authorKind: entry.authorKind,
    proposedBy: entry.proposedBy,
    approvedBy: entry.approvedBy,
    status: entry.status,
    version: entry.version,
    supersedesId: entry.supersedesId,
    decisionNote: entry.decisionNote,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
    activatedAt: entry.activatedAt,
    retiredAt: entry.retiredAt,
  };
}

interface ParsedBody {
  readonly ok: boolean;
  readonly body: Record<string, unknown>;
  readonly code: string;
}

/** Exact-key check: allowed keys pass; forged authority fields are distinguishable from typos. */
function parseBody(raw: unknown, allowed: readonly string[], forgedCode: string, unknownCode: string): ParsedBody {
  if (!isPlainRecord(raw)) return { ok: false, body: {}, code: unknownCode };
  for (const key of Object.keys(raw)) {
    if (allowed.includes(key)) continue;
    return { ok: false, body: {}, code: FORGED_AUTHORITY_KEYS.has(key) ? forgedCode : unknownCode };
  }
  return { ok: true, body: raw, code: "" };
}

export class CompanionCoreMemoryService {
  private readonly coreStore: CompanionCoreMemoryStore;
  private readonly actionStore: CompanionActionCapabilityStore;
  private readonly ownerId: typeof COMPANION_CORE_MEMORY_SERVICE_OWNER_ID;
  private readonly trustedOwner: CompanionActionTrustedOwner;

  constructor(options: CompanionCoreMemoryServiceOptions) {
    if (!options || typeof options !== "object") throw new Error("CompanionCoreMemoryService options 缺失");
    if (options.ownerId !== COMPANION_CORE_MEMORY_SERVICE_OWNER_ID) {
      throw new Error("CompanionCoreMemoryService 仅绑定受信 owner=owner，不接受其他主人身份");
    }
    if (options.coreStore.getBinding().ownerId !== options.ownerId) {
      throw new Error("CompanionCoreMemoryStore 绑定的主人与核心记忆服务不一致");
    }
    if (options.actionStore.getOwnerId() !== options.ownerId) {
      throw new Error("CompanionActionCapabilityStore 绑定的主人与核心记忆服务不一致");
    }
    this.coreStore = options.coreStore;
    this.actionStore = options.actionStore;
    this.ownerId = options.ownerId;
    this.trustedOwner = Object.freeze({ kind: "owner", ownerId: this.ownerId });
  }

  /**
   * Safe read projection. `active` and `pending` are never mixed: only `active` is effective
   * context. `history` contains terminal rows only and is paginated by limit/offset.
   */
  snapshot(rawOptions: unknown = {}): DomainResult<CompanionCoreMemorySnapshot> {
    try {
      if (!isPlainRecord(rawOptions)) return fail("CORE_MEMORY_INVALID");
      for (const key of Object.keys(rawOptions)) {
        if (key !== "limit" && key !== "offset") return fail("CORE_MEMORY_INVALID");
      }
      const limit = rawOptions.limit === undefined ? PAGE.defaultLimit : rawOptions.limit;
      const offset = rawOptions.offset === undefined ? 0 : rawOptions.offset;
      if (!isPositiveSafeInteger(limit) || limit > PAGE.maxLimit) return fail("CORE_MEMORY_INVALID");
      if (!isNonNegativeSafeInteger(offset) || offset > PAGE.maxOffset) return fail("CORE_MEMORY_INVALID");

      const active = this.coreStore.listActive().map(toView);
      const pending = this.coreStore.listPending().map(toView);
      const page = this.coreStore.listTerminalPage({ limit, offset });
      const history = page.entries.map(toView);
      const activeChars = active.reduce((sum, entry) => sum + codePointLength(entry.text), 0);
      return okResult({
        active,
        pending,
        history,
        historyPage: { limit, offset, total: page.total, hasMore: offset + history.length < page.total },
        limits: {
          textMaxChars: LIMITS.textMaxChars,
          maxActiveEntries: LIMITS.maxActiveEntries,
          maxActiveTextChars: LIMITS.maxActiveTextChars,
          maxPendingProposals: LIMITS.maxPendingProposals,
          maxSourceRefs: LIMITS.maxSourceRefs,
          maxSourceRefChars: LIMITS.maxSourceRefChars,
          maxDecisionNoteChars: LIMITS.maxDecisionNoteChars,
          maxPageSize: LIMITS.maxPageSize,
          maxHistoryPageSize: PAGE.maxLimit,
          used: { activeEntries: active.length, activeChars, pendingProposals: pending.length },
        },
        binding: this.coreStore.getBinding(),
      });
    } catch (error) {
      return fail(codeFromThrown(error));
    }
  }

  /** Owner create: first-class owner-authored active entry (trusted owner route gesture). */
  createEntry(raw: unknown): DomainResult<CompanionCoreMemoryEntryView> {
    const parsed = parseBody(raw, ["category", "text", "sourceRefs"], "CORE_MEMORY_FORBIDDEN", "CORE_MEMORY_INVALID");
    if (!parsed.ok) return fail(parsed.code);
    try {
      const result = this.coreStore.createOwnerEntry({
        category: parsed.body.category as CompanionCoreMemoryCategory,
        text: parsed.body.text as string,
        ...(parsed.body.sourceRefs !== undefined ? { sourceRefs: parsed.body.sourceRefs as readonly string[] } : {}),
      });
      if (!result.ok) return fail(result.code);
      return okResult(toView(result.data));
    } catch (error) {
      return fail(codeFromThrown(error));
    }
  }

  /** Owner edit = atomic replace: old active retired, new active inserted, old row kept as history. */
  replaceEntry(raw: unknown): DomainResult<CompanionCoreMemoryEntryView> {
    const parsed = parseBody(
      raw,
      ["supersedesId", "category", "text", "sourceRefs"],
      "CORE_MEMORY_FORBIDDEN",
      "CORE_MEMORY_INVALID",
    );
    if (!parsed.ok) return fail(parsed.code);
    const supersedesId = parsed.body.supersedesId;
    if (typeof supersedesId !== "string" || supersedesId.length === 0) return fail("CORE_MEMORY_INVALID");
    try {
      const result = this.coreStore.createOwnerEntry({
        supersedesId,
        category: parsed.body.category as CompanionCoreMemoryCategory,
        text: parsed.body.text as string,
        ...(parsed.body.sourceRefs !== undefined ? { sourceRefs: parsed.body.sourceRefs as readonly string[] } : {}),
      });
      if (!result.ok) return fail(result.code);
      return okResult(toView(result.data));
    } catch (error) {
      return fail(codeFromThrown(error));
    }
  }

  /** Owner retire: active -> retired, row kept. A repeated retire conflicts without changing state. */
  retireEntry(raw: unknown): DomainResult<CompanionCoreMemoryEntryView> {
    const parsed = parseBody(raw, ["id", "note"], "CORE_MEMORY_FORBIDDEN", "CORE_MEMORY_INVALID");
    if (!parsed.ok) return fail(parsed.code);
    const id = parsed.body.id;
    if (typeof id !== "string" || id.length === 0) return fail("CORE_MEMORY_INVALID");
    const note = parsed.body.note;
    if (note !== undefined && note !== null && typeof note !== "string") return fail("CORE_MEMORY_INVALID");
    try {
      const result = this.coreStore.retireOwnerEntry(id, note !== undefined && note !== null ? { reason: note } : {});
      if (!result.ok) return fail(result.code);
      return okResult(toView(result.data));
    } catch (error) {
      return fail(codeFromThrown(error));
    }
  }

  /**
   * Mint one short-lived, single-use owner capability bound to one exact proposal decision.
   * `targetRevision` in the request is the observed pending row.version; the returned
   * `target.revision` is the opaque state digest to send back verbatim to `act`.
   * `supersedesId` is only valid for `proposal.confirm` and names the active entry to replace.
   */
  issueCapability(raw: unknown): DomainResult<IssuedCompanionCoreMemoryCapability> {
    try {
      const parsed = parseBody(
        raw,
        ["action", "targetId", "targetRevision", "ttlSeconds", "supersedesId"],
        "CAPABILITY_INVALID",
        "CAPABILITY_INVALID",
      );
      if (!parsed.ok) return fail(parsed.code);
      const body = parsed.body;
      if (!isCompanionCoreMemoryCapabilityAction(body.action)) return fail("CAPABILITY_INVALID");
      const action = body.action;
      if (typeof body.targetId !== "string" || body.targetId.length === 0) return fail("CORE_MEMORY_INVALID");
      const targetId = body.targetId;
      if (!isPositiveSafeInteger(body.targetRevision)) return fail("CORE_MEMORY_INVALID");
      if (body.ttlSeconds !== undefined) {
        if (!isPositiveSafeInteger(body.ttlSeconds) || body.ttlSeconds > 300) return fail("CAPABILITY_INVALID");
      }
      let supersedesId: string | null = null;
      if (body.supersedesId !== undefined && body.supersedesId !== null) {
        if (typeof body.supersedesId !== "string" || body.supersedesId.length === 0) return fail("CORE_MEMORY_INVALID");
        if (action !== "proposal.confirm") return fail("CORE_MEMORY_INVALID");
        supersedesId = body.supersedesId;
      }

      const row = this.coreStore.get(targetId);
      if (!row) return fail("CORE_MEMORY_NOT_FOUND");
      if (row.status !== "proposed" || row.authorKind !== "companion_model") return fail("CORE_MEMORY_CONFLICT");
      if (body.targetRevision !== row.version) return fail("CORE_MEMORY_CONFLICT");
      if (supersedesId !== null) {
        if (supersedesId === row.id) return fail("CORE_MEMORY_INVALID");
        const old = this.coreStore.get(supersedesId);
        if (!old) return fail("CORE_MEMORY_NOT_FOUND");
        if (old.status !== "active") return fail("CORE_MEMORY_CONFLICT");
      }

      const bindingRevision = this.bindingRevision(row, supersedesId);
      const issued = this.actionStore.issue({
        actor: this.trustedOwner,
        action: action as CompanionActionCapability,
        target: { kind: "proposal", id: row.id, revision: bindingRevision },
        ...(body.ttlSeconds !== undefined ? { ttlSeconds: body.ttlSeconds as number } : {}),
      });
      if (!issued.ok) return fail(issued.code);
      return okResult({
        capabilityId: issued.data.capabilityId,
        token: issued.data.token,
        expiresAt: issued.data.expiresAt,
        action,
        target: { kind: "proposal", id: row.id, revision: bindingRevision },
      });
    } catch (error) {
      return fail(codeFromThrown(error));
    }
  }

  /**
   * Consume the owner capability first (atomic single-use gate), then re-check the current
   * state digest and apply approve/reject through the store. A failed consume changes nothing.
   * A successful consume followed by a stale-state/domain failure never rolls the capability
   * back: it is spent and the owner must confirm again.
   */
  act(raw: unknown): DomainResult<CompanionCoreMemoryActResult> {
    let consumed: CompanionActionCapabilityView;
    let action: CompanionCoreMemoryCapabilityAction;
    let targetId: string;
    let supersedesId: string | null;
    let note: string | null | undefined;
    try {
      const parsed = parseBody(
        raw,
        ["capabilityToken", "action", "targetId", "targetRevision", "supersedesId", "note"],
        "CAPABILITY_INVALID",
        "CAPABILITY_INVALID",
      );
      if (!parsed.ok) return fail(parsed.code);
      const body = parsed.body;
      if (typeof body.capabilityToken !== "string" || body.capabilityToken.length === 0) {
        return fail("CAPABILITY_INVALID");
      }
      if (!isCompanionCoreMemoryCapabilityAction(body.action)) return fail("CAPABILITY_INVALID");
      action = body.action;
      if (typeof body.targetId !== "string" || body.targetId.length === 0) return fail("CORE_MEMORY_INVALID");
      targetId = body.targetId;
      if (typeof body.targetRevision !== "string" || body.targetRevision.length === 0) {
        return fail("CORE_MEMORY_INVALID");
      }
      if (body.supersedesId !== undefined && body.supersedesId !== null) {
        if (typeof body.supersedesId !== "string" || body.supersedesId.length === 0) {
          return fail("CORE_MEMORY_INVALID");
        }
        if (action !== "proposal.confirm") return fail("CORE_MEMORY_INVALID");
        supersedesId = body.supersedesId;
      } else {
        supersedesId = null;
      }
      if (body.note !== undefined && body.note !== null && typeof body.note !== "string") {
        return fail("CORE_MEMORY_INVALID");
      }
      note = body.note as string | null | undefined;
      if (action === "proposal.confirm" && note !== undefined && note !== null) return fail("CORE_MEMORY_INVALID");

      const consumedResult = this.actionStore.consume(body.capabilityToken, {
        action: action as CompanionActionCapability,
        target: { kind: "proposal", id: targetId },
        targetRevision: body.targetRevision,
      });
      if (!consumedResult.ok) return fail(consumedResult.code);
      consumed = consumedResult.data;
    } catch (error) {
      return fail(codeFromThrown(error));
    }

    try {
      const row = this.coreStore.get(targetId);
      if (!row) return fail("CORE_MEMORY_NOT_FOUND");
      if (row.status !== "proposed") return fail("CORE_MEMORY_CONFLICT");
      if (this.bindingRevision(row, supersedesId) !== consumed.target.revision) return fail("CORE_MEMORY_CONFLICT");

      const applied = action === "proposal.confirm"
        ? this.coreStore.approveProposal(row.id, {
            expectedVersion: row.version,
            ...(supersedesId !== null ? { supersedesId } : {}),
          })
        : this.coreStore.rejectProposal(row.id, {
            expectedVersion: row.version,
            ...(note !== undefined && note !== null ? { reason: note } : {}),
          });
      if (!applied.ok) return fail(applied.code);
      return okResult({ capabilityId: consumed.id, action, entry: toView(applied.data) });
    } catch (error) {
      return fail(codeFromThrown(error));
    }
  }

  /**
   * State-sensitive binding digest: proposal status/version + digest of the whole active set +
   * digest of the active row this confirmation would replace (if any). Any relevant change
   * between issue and act makes the old capability unusable.
   */
  private bindingRevision(row: CompanionCoreMemoryEntry, supersedesId: string | null): string {
    const active = this.coreStore.listActive();
    const activeDigest = sha256Hex(
      active.length === 0
        ? "none"
        : active.map((entry) => `${entry.id}@${String(entry.version)}@${entry.status}`).join("|"),
    ).slice(0, 16);
    let supersedeDigest = "none";
    if (supersedesId !== null) {
      const old = this.coreStore.get(supersedesId);
      supersedeDigest = old
        ? sha256Hex(`${old.id}@${String(old.version)}@${old.status}`).slice(0, 12)
        : "missing";
    }
    return `cm1.${row.status}.${String(row.version)}.${activeDigest}.${supersedeDigest}`;
  }
}
