/**
 * Owner-authorized Companion identity and self-revision store (control database).
 *
 * The store owns only identity binding and versioned self content. It never writes the
 * existing CompanionProfile preferences, messages, records, permissions, grants, model
 * routes, prompts, or the built-in Constitution. Every write returns the repository's
 * DomainResult envelope; expected validation/authorization/CAS failures never throw.
 *
 * Authorization boundary: `actor` is derived by the trusted host after authenticating the
 * surface. This module enforces role and identity binding, not transport authentication.
 * A Companion/model caller may only propose or withdraw its own pending proposal. The owner
 * is the only actor allowed to create owner revisions, activate, approve, reject or roll back.
 */
import {
  COMPANION_CONSTITUTION,
  COMPANION_CONSTITUTION_VERSION,
  COMPANION_SAFE_FALLBACK_PERSONA,
  COMPANION_SELF_FIELD_LIMITS,
  CompanionSelfError,
  isCompanionSelfRevisionStatus,
  type CompanionIdentity,
  type CompanionSelfActor,
  type CompanionSelfAuthorKind,
  type CompanionSelfContent,
  type CompanionSelfEffective,
  type CompanionSelfListOptions,
  type CompanionSelfRevision,
  type CompanionSelfRevisionStatus,
  type CompanionSelfSourceTaint,
  type CompanionSelfTaintReport,
  type CompanionSelfSourceRef,
} from "../domain/companion-self.ts";
import { errResult, okResult, type DomainResult } from "../domain/types.ts";
import { generateUlid, nowIso } from "../domain/ids.ts";
import { ensureMigrations } from "./migrator.ts";
import { inImmediateTx, type SqlDatabase } from "./sqlite-engine.ts";
import { registerStoreDatabase } from "./store-database.ts";
import { strOrNull } from "./store-helpers.ts";

type Row = Record<string, unknown>;

export interface CompanionSelfStoreOptions {
  /**
   * Host-authenticated human owner id, e.g. the existing human actor id "owner". It is
   * persisted once when the identity is first bound and must match on every later open.
   * It must differ from the Companion identity/profile id to keep the two roles unambiguous.
   */
  readonly ownerId: string;
  /** ISO timestamp source; injectable for deterministic tests. */
  readonly now?: () => string;
  /** Revision id factory; defaults to `self_<ULID>`. */
  readonly newId?: () => string;
}

export interface CreateOwnerRevisionInput {
  readonly actor: CompanionSelfActor;
  /** Head (MAX(revision)) observed by the owner, or 0 when no revision exists. */
  readonly expectedHeadRevision: number;
  /**
   * Required when activate is true (the default): the current active id observed by the owner,
   * or null when none. Optional for draft creation, which does not change the active revision.
   */
  readonly expectedActiveRevisionId?: string | null;
  /** Default true: the owner's explicit submit is also the approval. False creates a draft. */
  readonly activate?: boolean;
  readonly content: CompanionSelfContent;
  /** Undefined defaults to the current active revision (or null when none); null means root. */
  readonly parentRevisionId?: string | null;
  readonly sourceRefs?: readonly CompanionSelfSourceRef[];
  readonly note?: string | null;
}

export interface ProposeCompanionRevisionInput {
  readonly actor: CompanionSelfActor;
  readonly expectedHeadRevision: number;
  readonly content: CompanionSelfContent;
  readonly parentRevisionId?: string | null;
  readonly sourceRefs?: readonly CompanionSelfSourceRef[];
}

export interface ActivateRevisionInput {
  readonly actor: CompanionSelfActor;
  readonly revisionId: string;
  /** Row CAS token observed in list/getActive/getRevision. */
  readonly expectedVersion: number;
  /** Current active id observed by the owner, or null when none. Required for replacement safety. */
  readonly expectedActiveRevisionId: string | null;
  readonly note?: string | null;
}

export interface ReviewProposalInput {
  readonly actor: CompanionSelfActor;
  readonly revisionId: string;
  readonly decision: "approve" | "reject";
  readonly expectedVersion: number;
  readonly expectedActiveRevisionId: string | null;
  readonly note?: string | null;
}

export interface WithdrawProposalInput {
  readonly actor: CompanionSelfActor;
  readonly revisionId: string;
  readonly expectedVersion: number;
  readonly note?: string | null;
}

export interface RollbackInput {
  readonly actor: CompanionSelfActor;
  /** A previously active revision (status retired); never mutated. */
  readonly targetRevisionId: string;
  readonly expectedHeadRevision: number;
  readonly expectedActiveRevisionId: string | null;
  readonly note?: string | null;
}

const UNSAFE_TEXT = /[\u0000-\u001F\u007F-\u009F\u061C\u202A-\u202E\u2066-\u2069]/u;
const SOURCE_REF_KIND = /^[a-z][a-z0-9_.-]{0,31}$/;
const TAINT_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const DEFAULT_TAINT_REASON = "source_record_forgotten";
const MAX_PAGE = 500;

export interface TaintByRecordOptions {
  /** UTC timestamp; defaults to the store's clock. Must be `YYYY-MM-DDTHH:mm:ss.sssZ`. */
  readonly now?: string;
  /** Short content-free reason label; defaults to `source_record_forgotten`. */
  readonly reason?: string;
}

export interface TaintByThreadSummaryOptions {
  /** The forgotten record whose summary invalidation caused this taint. */
  readonly recordId: string;
  /** When set, a sourceRef with a `revision` field must match it; absent revision is matched conservatively. */
  readonly summaryVersion?: number;
  /** UTC timestamp; defaults to the store's clock. Must be `YYYY-MM-DDTHH:mm:ss.sssZ`. */
  readonly now?: string;
  /** Short content-free reason label; defaults to `source_summary_forgotten`. */
  readonly reason?: string;
}

export interface CompanionSelfRevisionTaintView extends CompanionSelfRevision {
  readonly tainted: boolean;
}

function invalid(message: string, detail?: Readonly<Record<string, unknown>>): never {
  throw new CompanionSelfError("SELF_INVALID", message, detail);
}

function conflict(message: string, detail?: Readonly<Record<string, unknown>>): never {
  throw new CompanionSelfError("SELF_CONFLICT", message, detail);
}

function forbidden(message: string): never {
  throw new CompanionSelfError("SELF_FORBIDDEN", message);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function exactKeys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) invalid(`${label} 含未知字段：${key}`, { field: label, key });
  }
}

function text(
  value: unknown,
  max: number,
  field: string,
  options: { readonly canonical?: boolean } = {},
): string {
  if (typeof value !== "string") invalid(`${field} 必须为字符串`, { field });
  if (!value.isWellFormed()) invalid(`${field} 包含非法 UTF-16`, { field });
  if (UNSAFE_TEXT.test(value)) invalid(`${field} 包含控制字符或方向覆盖字符`, { field });
  if (options.canonical) {
    if (value !== value.trim()) invalid(`${field} 首尾不能含空白`, { field });
  }
  const normalized = options.canonical ? value : value.trim();
  if (normalized.length === 0) invalid(`${field} 不能为空`, { field });
  if (normalized.length > max) invalid(`${field} 长度不能超过 ${max} 字符`, { field, max });
  return normalized;
}

function optionalNote(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null;
  return text(value, COMPANION_SELF_FIELD_LIMITS.decisionNote, field);
}

function canonicalId(value: unknown, field: string): string {
  const id = text(value, 128, field, { canonical: true });
  if (/\s/u.test(id)) invalid(`${field} 不能包含空白`, { field });
  return id;
}

function integerAtLeast(value: unknown, min: number, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) {
    invalid(`${field} 必须为不小于 ${min} 的整数`, { field });
  }
  return value;
}

function booleanValue(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") invalid(`${field} 必须为布尔值`, { field });
  return value;
}

function parseActor(raw: unknown, field: string): CompanionSelfActor {
  if (!isPlainRecord(raw)) invalid(`${field} 必须为普通对象`, { field });
  exactKeys(raw, ["kind", "id"], field);
  if (raw.kind !== "owner" && raw.kind !== "companion_model") {
    invalid(`${field}.kind 必须为 owner 或 companion_model`, { field: `${field}.kind` });
  }
  return { kind: raw.kind, id: canonicalId(raw.id, `${field}.id`) };
}

function validateContent(raw: unknown): CompanionSelfContent {
  if (!isPlainRecord(raw)) invalid("content 必须为普通对象", { field: "content" });
  exactKeys(
    raw,
    ["expression", "personality", "workPrinciples", "relationshipBoundaries"],
    "content",
  );
  const limits = COMPANION_SELF_FIELD_LIMITS;
  const expression = text(raw.expression, limits.expression, "content.expression");
  const personality = text(raw.personality, limits.personality, "content.personality");
  const workPrinciples = text(raw.workPrinciples, limits.workPrinciples, "content.workPrinciples");
  const relationshipBoundaries = text(
    raw.relationshipBoundaries,
    limits.relationshipBoundaries,
    "content.relationshipBoundaries",
  );
  if (expression.length + personality.length + workPrinciples.length + relationshipBoundaries.length > limits.total) {
    invalid(`content 总长度不能超过 ${limits.total} 字符`, { field: "content" });
  }
  return { expression, personality, workPrinciples, relationshipBoundaries };
}

function validateSourceRefs(raw: unknown): CompanionSelfSourceRef[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) invalid("sourceRefs 必须为数组", { field: "sourceRefs" });
  const limits = COMPANION_SELF_FIELD_LIMITS;
  if (raw.length > limits.sourceRefs) {
    invalid(`sourceRefs 最多 ${limits.sourceRefs} 项`, { field: "sourceRefs" });
  }
  const refs: CompanionSelfSourceRef[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const label = `sourceRefs[${i}]`;
    const entry: unknown = raw[i];
    if (!isPlainRecord(entry)) invalid(`${label} 必须为普通对象`, { field: label });
    exactKeys(entry, ["kind", "id", "revision"], label);
    const kind = text(entry.kind, limits.sourceRefKind, `${label}.kind`);
    if (!SOURCE_REF_KIND.test(kind)) {
      invalid(`${label}.kind 必须是小写标识符`, { field: `${label}.kind` });
    }
    const id = text(entry.id, limits.sourceRefId, `${label}.id`);
    if (entry.revision === undefined) {
      refs.push({ kind, id });
    } else if (typeof entry.revision === "number") {
      if (!Number.isSafeInteger(entry.revision) || entry.revision < 0) {
        invalid(`${label}.revision 必须为非负整数或非空字符串`, { field: `${label}.revision` });
      }
      refs.push({ kind, id, revision: entry.revision });
    } else if (typeof entry.revision === "string") {
      refs.push({ kind, id, revision: text(entry.revision, limits.sourceRefRevision, `${label}.revision`) });
    } else {
      invalid(`${label}.revision 必须为非负整数或非空字符串`, { field: `${label}.revision` });
    }
  }
  if (JSON.stringify(refs).length > 16384) invalid("sourceRefs 序列化后过长", { field: "sourceRefs" });
  return refs;
}

function parseParentId(raw: unknown): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  return canonicalId(raw, "parentRevisionId");
}

function asRevision(row: Row): CompanionSelfRevision {
  let sourceRefs: CompanionSelfSourceRef[];
  try {
    const parsed: unknown = JSON.parse(String(row.source_refs_json));
    if (!Array.isArray(parsed)) throw new Error("not an array");
    sourceRefs = parsed as CompanionSelfSourceRef[];
  } catch {
    throw new CompanionSelfError("SELF_CONFLICT", "self revision sourceRefs 数据损坏");
  }
  return {
    id: String(row.id),
    companionId: String(row.companion_id),
    revision: Number(row.revision),
    status: row.status as CompanionSelfRevisionStatus,
    authorKind: row.author_kind as CompanionSelfAuthorKind,
    proposedBy: String(row.proposed_by),
    approvedBy: strOrNull(row.approved_by),
    reviewedBy: strOrNull(row.reviewed_by),
    decisionNote: strOrNull(row.decision_note),
    parentRevisionId: strOrNull(row.parent_revision_id),
    rollbackOfRevisionId: strOrNull(row.rollback_of_revision_id),
    sourceRefs,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    activatedAt: strOrNull(row.activated_at),
    retiredAt: strOrNull(row.retired_at),
    reviewedAt: strOrNull(row.reviewed_at),
    version: Number(row.version),
    expression: String(row.expression),
    personality: String(row.personality),
    workPrinciples: String(row.work_principles),
    relationshipBoundaries: String(row.relationship_boundaries),
  };
}

function contentOf(revision: CompanionSelfRevision): CompanionSelfContent {
  return {
    expression: revision.expression,
    personality: revision.personality,
    workPrinciples: revision.workPrinciples,
    relationshipBoundaries: revision.relationshipBoundaries,
  };
}

export class CompanionSelfStore {
  private readonly db: SqlDatabase;
  private readonly ownerId: string;
  private readonly identity: CompanionIdentity;
  private readonly now: () => string;
  private readonly newId: () => string;

  /**
   * Binding policy: first construction on a control DB reuses the singleton CompanionProfile
   * (seeding it only when absent), then inserts sf_companion_identity with that profile's
   * id/createdAt and options.ownerId in one immediate transaction. Existing profile/identity
   * rows are never overwritten: reopening with a different ownerId, or finding a profile
   * id/createdAt mismatch, throws SELF_CONFLICT; ownerId equal to the profile id is invalid.
   */
  constructor(db: SqlDatabase, options: CompanionSelfStoreOptions) {
    if (!options || typeof options !== "object") invalid("CompanionSelfStore options 缺失");
    if (options.now !== undefined && typeof options.now !== "function") invalid("now 必须为函数");
    if (options.newId !== undefined && typeof options.newId !== "function") invalid("newId 必须为函数");
    this.db = db;
    this.ownerId = canonicalId(options.ownerId, "ownerId");
    this.now = options.now ?? nowIso;
    this.newId = options.newId ?? (() => `self_${generateUlid()}`);
    registerStoreDatabase(this, db);
    this.identity = this.initialize();
  }

  private initialize(): CompanionIdentity {
    ensureMigrations(this.db, "control");
    return inImmediateTx(this.db, () => {
      let profile = this.db.prepare(
        "SELECT id, created_at, schema_version FROM sf_companion_profile WHERE singleton=1",
      ).get();
      if (!profile) {
        // Same singleton seed shape as CompanionStore: first user of the fresh control DB
        // gets a stable profile id; an existing profile is never overwritten.
        this.db.prepare(
          "INSERT OR IGNORE INTO sf_companion_profile(singleton,schema_version,id,created_at) VALUES (1,1,?,?)",
        ).run(`sf_${generateUlid()}`, this.now());
        profile = this.db.prepare(
          "SELECT id, created_at, schema_version FROM sf_companion_profile WHERE singleton=1",
        ).get();
      }
      if (!profile || Number(profile.schema_version) !== 1) {
        throw new CompanionSelfError("SELF_CONFLICT", "Companion profile 缺失或版本不兼容");
      }
      const profileId = canonicalId(profile.id, "sf_companion_profile.id");
      const profileCreatedAt = text(
        profile.created_at, 64, "sf_companion_profile.created_at", { canonical: true },
      );
      const existing = this.db.prepare(
        "SELECT id, created_at, owner_id, profile_id FROM sf_companion_identity WHERE singleton=1",
      ).get();
      if (existing) {
        if (String(existing.id) !== profileId || String(existing.profile_id) !== profileId) {
          conflict("CompanionIdentity 与当前 CompanionProfile 冲突", {
            identityId: String(existing.id),
            profileId,
          });
        }
        if (String(existing.created_at) !== profileCreatedAt) {
          conflict("CompanionIdentity.createdAt 与当前 CompanionProfile 不一致", {
            identityCreatedAt: String(existing.created_at),
            profileCreatedAt,
          });
        }
        if (String(existing.owner_id) !== this.ownerId) {
          conflict("CompanionIdentity.ownerId 不匹配；已绑定的主人身份不可更换", {
            expectedOwnerId: String(existing.owner_id),
            suppliedOwnerId: this.ownerId,
          });
        }
        return { id: profileId, createdAt: profileCreatedAt, ownerId: this.ownerId };
      }
      if (this.ownerId === profileId) {
        invalid("ownerId 不能等于 Companion identity/profile id；主人与她的身份必须可区分", { field: "ownerId" });
      }
      this.db.prepare(
        "INSERT INTO sf_companion_identity(singleton,id,created_at,owner_id,profile_id,bound_at) VALUES (1,?,?,?,?,?)",
      ).run(profileId, profileCreatedAt, this.ownerId, profileId, this.now());
      const bound = this.db.prepare(
        "SELECT id, created_at, owner_id FROM sf_companion_identity WHERE singleton=1",
      ).get();
      if (!bound) conflict("CompanionIdentity 绑定失败");
      return {
        id: String(bound.id),
        createdAt: String(bound.created_at),
        ownerId: String(bound.owner_id),
      };
    });
  }

  private wrapWrite<T>(work: () => T): DomainResult<T> {
    try {
      return okResult(work());
    } catch (error) {
      if (error instanceof CompanionSelfError) {
        return errResult(error.code, error.message, error.detail);
      }
      return errResult(
        "SELF_STORAGE_FAILED",
        error instanceof Error ? error.message : "Companion self storage failed",
      );
    }
  }

  private requireActor(raw: unknown, expected: "owner" | "companion_model", field = "actor"): CompanionSelfActor {
    const actor = parseActor(raw, field);
    if (actor.kind !== expected) {
      forbidden(expected === "owner" ? "只有主人可以执行此操作" : "只有她本人（companion_model）可以执行此操作");
    }
    const expectedId = expected === "owner" ? this.ownerId : this.identity.id;
    if (actor.id !== expectedId) forbidden("actor 身份与绑定角色不匹配，拒绝冒充");
    return actor;
  }

  private revisionRow(id: string): Row | undefined {
    return this.db.prepare(
      "SELECT * FROM sf_companion_self_revisions WHERE id=? AND companion_id=?",
    ).get(id, this.identity.id);
  }

  private currentHead(): number {
    const row = this.db.prepare(
      "SELECT COALESCE(MAX(revision), 0) AS head FROM sf_companion_self_revisions WHERE companion_id=?",
    ).get(this.identity.id);
    return Number(row?.head ?? 0);
  }

  private activeRow(): Row | undefined {
    return this.db.prepare(
      "SELECT * FROM sf_companion_self_revisions WHERE companion_id=? AND status='active'",
    ).get(this.identity.id);
  }

  private assertActiveCas(expected: string | null, active: Row | undefined): void {
    const actual = active ? String(active.id) : null;
    if (actual !== expected) {
      conflict("当前生效版本已变化，请刷新后重试", {
        expectedActiveRevisionId: expected,
        actualActiveRevisionId: actual,
      });
    }
  }

  private assertHeadCas(expected: number, actual: number): void {
    if (expected !== actual) {
      conflict("自我修订版本头已变化，请刷新后重试", {
        expectedHeadRevision: expected,
        actualHeadRevision: actual,
      });
    }
  }

  private assertParentExists(parentId: string | null): void {
    if (parentId !== null && !this.revisionRow(parentId)) {
      throw new CompanionSelfError("SELF_NOT_FOUND", "parentRevisionId 不存在", { parentRevisionId: parentId });
    }
  }

  private retireActive(active: Row, now: string): void {
    const result = this.db.prepare(
      "UPDATE sf_companion_self_revisions SET status='retired', retired_at=?, updated_at=?, version=version+1 "
      + "WHERE id=? AND status='active' AND version=?",
    ).run(now, now, String(active.id), Number(active.version));
    if (Number(result.changes) !== 1) conflict("当前生效版本在事务中发生变化，请重试");
  }

  private nextRevisionId(): string {
    return canonicalId(this.newId(), "generated revision id");
  }

  private insertRow(fields: {
    readonly id: string;
    readonly revision: number;
    readonly status: "draft" | "proposed" | "active";
    readonly authorKind: CompanionSelfAuthorKind;
    readonly proposedBy: string;
    readonly approvedBy: string | null;
    readonly reviewedBy: string | null;
    readonly decisionNote: string | null;
    readonly content: CompanionSelfContent;
    readonly parentRevisionId: string | null;
    readonly rollbackOfRevisionId: string | null;
    readonly sourceRefs: readonly CompanionSelfSourceRef[];
    readonly now: string;
    readonly activatedAt: string | null;
    readonly reviewedAt: string | null;
  }): CompanionSelfRevision {
    this.db.prepare(
      `INSERT INTO sf_companion_self_revisions(
         id, companion_id, revision, status, author_kind, proposed_by, approved_by, reviewed_by,
         decision_note, expression, personality, work_principles, relationship_boundaries,
         parent_revision_id, rollback_of_revision_id, source_refs_json,
         created_at, updated_at, activated_at, retired_at, reviewed_at, version
       ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,?,1)`,
    ).run(
      fields.id,
      this.identity.id,
      fields.revision,
      fields.status,
      fields.authorKind,
      fields.proposedBy,
      fields.approvedBy,
      fields.reviewedBy,
      fields.decisionNote,
      fields.content.expression,
      fields.content.personality,
      fields.content.workPrinciples,
      fields.content.relationshipBoundaries,
      fields.parentRevisionId,
      fields.rollbackOfRevisionId,
      JSON.stringify(fields.sourceRefs),
      fields.now,
      fields.now,
      fields.activatedAt,
      fields.reviewedAt,
    );
    const row = this.revisionRow(fields.id);
    if (!row) throw new CompanionSelfError("SELF_CONFLICT", "self revision 写入后无法读回");
    return asRevision(row);
  }

  private activatePending(
    row: Row,
    expectedVersion: number,
    expectedActive: string | null,
    note: string | null | undefined,
    now: string,
  ): CompanionSelfRevision {
    const status = String(row.status);
    if (status !== "draft" && status !== "proposed") {
      conflict("只有 draft 或 proposed 版本可以激活", { revisionId: String(row.id), status });
    }
    if (this.isTainted(String(row.id))) {
      throw new CompanionSelfError("SELF_TAINTED", "该自我修订的来源已被遗忘，不能激活。", {
        revisionId: String(row.id),
      });
    }
    if (Number(row.version) !== expectedVersion) {
      conflict("自我修订行版本已变化，请刷新后重试", {
        expectedVersion,
        actualVersion: Number(row.version),
      });
    }
    const active = this.activeRow();
    this.assertActiveCas(expectedActive, active);
    if (active && String(active.id) === String(row.id)) conflict("该版本已经生效");
    if (active) this.retireActive(active, now);
    const decisionNote = note === undefined ? strOrNull(row.decision_note) : note;
    const result = this.db.prepare(
      `UPDATE sf_companion_self_revisions
          SET status='active', approved_by=?, reviewed_by=?, reviewed_at=?, decision_note=?,
              activated_at=?, updated_at=?, version=version+1
        WHERE id=? AND status=? AND version=?`,
    ).run(
      this.ownerId,
      this.ownerId,
      now,
      decisionNote,
      now,
      now,
      String(row.id),
      status,
      expectedVersion,
    );
    if (Number(result.changes) !== 1) conflict("激活事务未命中预期版本，请重试");
    const after = this.revisionRow(String(row.id));
    if (!after) throw new CompanionSelfError("SELF_CONFLICT", "激活后无法读回版本");
    return asRevision(after);
  }

  getIdentity(): CompanionIdentity {
    return { id: this.identity.id, createdAt: this.identity.createdAt, ownerId: this.identity.ownerId };
  }

  /**
   * Current monotonic head observed by the trusted host. Draft creation and rollback use this
   * as their optimistic CAS input; no content or authorization decision is derived from it.
   */
  getHeadRevision(): number {
    return this.currentHead();
  }

  getConstitution() {
    // The built-in frozen object is the only Constitution surface: there is no update/delete.
    return COMPANION_CONSTITUTION;
  }

  getRevision(id: string): CompanionSelfRevision | null {
    const revisionId = canonicalId(id, "revisionId");
    const row = this.revisionRow(revisionId);
    return row ? asRevision(row) : null;
  }

  getActive(): CompanionSelfRevision | null {
    const row = this.activeRow();
    return row ? asRevision(row) : null;
  }

  /**
   * Context-facing active self. A tainted active revision is not usable as context (returns
   * null); the caller's existing neutral-safe fallback applies unchanged. `getActive()` keeps
   * returning the raw active row so the owner can still see what state the record is in.
   */
  getActiveForContext(): CompanionSelfRevision | null {
    const active = this.getActive();
    if (!active) return null;
    return this.isTainted(active.id) ? null : active;
  }

  /** True when this revision id has an append-only source taint row. */
  isTainted(revisionId: string): boolean {
    const id = canonicalId(revisionId, "revisionId");
    const row = this.db.prepare(
      "SELECT 1 AS hit FROM sf_companion_self_source_taints WHERE revision_id=?",
    ).get(id);
    return row !== undefined;
  }

  /** All source taint rows for this Companion, oldest revision first; optional record filter. */
  listTainted(recordId?: string): CompanionSelfSourceTaint[] {
    let rows: Row[];
    if (recordId === undefined) {
      rows = this.db.prepare(
        "SELECT t.revision_id, t.record_id, t.tainted_at, t.reason "
        + "FROM sf_companion_self_source_taints t JOIN sf_companion_self_revisions r ON r.id=t.revision_id "
        + "WHERE r.companion_id=? ORDER BY r.revision ASC, t.revision_id ASC",
      ).all(this.identity.id);
    } else {
      const record = canonicalId(recordId, "recordId");
      rows = this.db.prepare(
        "SELECT t.revision_id, t.record_id, t.tainted_at, t.reason "
        + "FROM sf_companion_self_source_taints t JOIN sf_companion_self_revisions r ON r.id=t.revision_id "
        + "WHERE r.companion_id=? AND t.record_id=? ORDER BY r.revision ASC, t.revision_id ASC",
      ).all(this.identity.id, record);
    }
    return rows.map((row) => ({
      revisionId: String(row.revision_id),
      recordId: String(row.record_id),
      taintedAt: String(row.tainted_at),
      reason: String(row.reason),
    }));
  }

  /** Owner-list view: the ordinary list rows plus a non-persisted `tainted` boolean. */
  listWithTaint(options: CompanionSelfListOptions = {}): CompanionSelfRevisionTaintView[] {
    const tainted = new Set(this.listTainted().map((entry) => entry.revisionId));
    return this.list(options).map((revision) => ({ ...revision, tainted: tainted.has(revision.id) }));
  }

  /**
   * Conservative lineage check used by rollback: the target, any `parentRevisionId` ancestor
   * or any `rollbackOfRevisionId` ancestor that is tainted blocks the rollback. The graph is
   * acyclic for rows created through this store; a visited set still guards malformed data.
   */
  hasTaintedLineage(revisionId: string): boolean {
    const start = canonicalId(revisionId, "revisionId");
    const seen = new Set<string>();
    const queue: string[] = [start];
    while (queue.length > 0) {
      const id = queue.pop()!;
      if (seen.has(id)) continue;
      seen.add(id);
      if (this.isTainted(id)) return true;
      const row = this.revisionRow(id);
      if (!row) continue;
      const parent = strOrNull(row.parent_revision_id);
      const rollbackOf = strOrNull(row.rollback_of_revision_id);
      if (parent !== null) queue.push(parent);
      if (rollbackOf !== null) queue.push(rollbackOf);
    }
    return false;
  }

  private assertSourceRefsNotTainted(sourceRefs: readonly CompanionSelfSourceRef[]): void {
    for (const ref of sourceRefs) {
      const hit = this.db.prepare(
        "SELECT 1 AS hit FROM sf_companion_self_source_taints WHERE record_id=? LIMIT 1",
      ).get(ref.id);
      if (hit !== undefined) {
        throw new CompanionSelfError("SELF_TAINTED", "该自我修订引用的来源已被遗忘，不能提交。", {
          recordId: ref.id,
        });
      }
    }
  }

  /**
   * Owner-internal forget hook: append a taint row for every self revision (any status,
   * including active/draft/proposed/retired) whose sourceRefs contains exactly this record id.
   * Idempotent: repeated calls insert nothing new and return the same id set. Returns ids only.
   */
  taintByRecord(recordId: string, options: TaintByRecordOptions = {}): DomainResult<CompanionSelfTaintReport> {
    return this.wrapWrite(() => {
      const targetRecordId = canonicalId(recordId, "recordId");
      if (!isPlainRecord(options)) invalid("taintByRecord options 必须为普通对象");
      exactKeys(options, ["now", "reason"], "taintByRecord options");
      const reason = options.reason === undefined
        ? DEFAULT_TAINT_REASON
        : text(options.reason, 200, "reason");
      const when = options.now === undefined ? this.now() : text(options.now, 64, "now", { canonical: true });
      if (!TAINT_TIME.test(when)) invalid("now 必须为 UTC 时间（YYYY-MM-DDTHH:mm:ss.sssZ）", { field: "now" });
      return inImmediateTx(this.db, () => {
        const rows = this.db.prepare(
          "SELECT * FROM sf_companion_self_revisions WHERE companion_id=? ORDER BY revision ASC",
        ).all(this.identity.id);
        const matched = rows
          .map((row) => asRevision(row))
          .filter((revision) => revision.sourceRefs.some((ref) => ref.id === targetRecordId))
          .map((revision) => revision.id);
        const already = new Set(this.listTainted(targetRecordId).map((entry) => entry.revisionId));
        const newly: string[] = [];
        for (const revisionId of matched) {
          if (already.has(revisionId)) continue;
          this.db.prepare(
            "INSERT INTO sf_companion_self_source_taints(revision_id, record_id, tainted_at, reason) VALUES (?,?,?,?)",
          ).run(revisionId, targetRecordId, when, reason);
          newly.push(revisionId);
        }
        const all = this.listTainted(targetRecordId).map((entry) => entry.revisionId);
        return {
          recordId: targetRecordId,
          taintedRevisionIds: all,
          newlyTaintedRevisionIds: newly,
        };
      });
    });
  }

  /**
   * Owner-internal forget hook (H2): a SelfRevision whose sourceRefs names a thread_summary that
   * was invalidated by a record forget is source-tainted exactly like a direct record ref.
   * `recordId` is the forgotten record that caused the summary invalidation and is stored in
   * the append-only taint row's record_id column (ids/time only; no new column).
   * Matching is exact on `{kind:'thread_summary', id}`; when the ref carries `revision` it must
   * equal summaryVersion (a missing revision is matched conservatively). Idempotent.
   */
  taintByThreadSummary(summaryId: string, options: TaintByThreadSummaryOptions): DomainResult<CompanionSelfTaintReport> {
    return this.wrapWrite(() => {
      const targetSummaryId = canonicalId(summaryId, "summaryId");
      if (!isPlainRecord(options)) invalid("taintByThreadSummary options 必须为普通对象");
      exactKeys(options, ["recordId", "summaryVersion", "now", "reason"], "taintByThreadSummary options");
      const causeRecordId = canonicalId(options.recordId, "recordId");
      if (options.summaryVersion !== undefined
        && (typeof options.summaryVersion !== "number" || !Number.isSafeInteger(options.summaryVersion) || options.summaryVersion < 1)) {
        invalid("summaryVersion 必须是正整数", { field: "summaryVersion" });
      }
      const reason = options.reason === undefined
        ? "source_summary_forgotten"
        : text(options.reason, 200, "reason");
      const when = options.now === undefined ? this.now() : text(options.now, 64, "now", { canonical: true });
      if (!TAINT_TIME.test(when)) invalid("now 必须为 UTC 时间（YYYY-MM-DDTHH:mm:ss.sssZ）", { field: "now" });
      return inImmediateTx(this.db, () => {
        const rows = this.db.prepare(
          "SELECT * FROM sf_companion_self_revisions WHERE companion_id=? ORDER BY revision ASC",
        ).all(this.identity.id);
        const matched = rows
          .map((row) => asRevision(row))
          .filter((revision) => revision.sourceRefs.some((ref) => {
            if (ref.kind !== "thread_summary" || ref.id !== targetSummaryId) return false;
            if (options.summaryVersion === undefined || ref.revision === undefined || ref.revision === null) return true;
            return String(ref.revision) === String(options.summaryVersion);
          }))
          .map((revision) => revision.id);
        const already = new Set(
          this.db.prepare("SELECT revision_id FROM sf_companion_self_source_taints").all()
            .map((row) => String(row.revision_id)),
        );
        const newly: string[] = [];
        for (const revisionId of matched) {
          if (already.has(revisionId)) continue;
          this.db.prepare(
            "INSERT INTO sf_companion_self_source_taints(revision_id, record_id, tainted_at, reason) VALUES (?,?,?,?)",
          ).run(revisionId, causeRecordId, when, reason);
          newly.push(revisionId);
        }
        return {
          recordId: causeRecordId,
          taintedRevisionIds: matched,
          newlyTaintedRevisionIds: newly,
        };
      });
    });
  }

  /**
   * Current effective self: the active revision, or a minimal non-persisted neutral persona
   * when none exists. This is the owner-facing projection: a tainted active row still shows
   * here (status is not rewritten). Context-facing callers use `effectiveForContext()`.
   */
  effectiveFallback(): CompanionSelfEffective {
    const active = this.getActive();
    const constitutionVersion = COMPANION_CONSTITUTION_VERSION;
    if (active) {
      return {
        source: "active",
        constitutionVersion,
        constitution: COMPANION_CONSTITUTION,
        revision: active,
        content: contentOf(active),
        activeRevisionId: active.id,
        activeRevision: active.revision,
        version: active.version,
      };
    }
    return {
      source: "safe_fallback",
      constitutionVersion,
      constitution: COMPANION_CONSTITUTION,
      revision: null,
      content: COMPANION_SAFE_FALLBACK_PERSONA,
      activeRevisionId: null,
      activeRevision: null,
      version: null,
    };
  }

  /** Context-facing projection: a tainted active revision yields the neutral-safe fallback. */
  effectiveForContext(): CompanionSelfEffective {
    const active = this.getActiveForContext();
    const constitutionVersion = COMPANION_CONSTITUTION_VERSION;
    if (active) {
      return {
        source: "active",
        constitutionVersion,
        constitution: COMPANION_CONSTITUTION,
        revision: active,
        content: contentOf(active),
        activeRevisionId: active.id,
        activeRevision: active.revision,
        version: active.version,
      };
    }
    return {
      source: "safe_fallback",
      constitutionVersion,
      constitution: COMPANION_CONSTITUTION,
      revision: null,
      content: COMPANION_SAFE_FALLBACK_PERSONA,
      activeRevisionId: null,
      activeRevision: null,
      version: null,
    };
  }

  list(options: CompanionSelfListOptions = {}): CompanionSelfRevision[] {
    if (!isPlainRecord(options)) invalid("list options 必须为普通对象");
    exactKeys(options, ["status", "limit", "offset"], "list options");
    if (options.status !== undefined && !isCompanionSelfRevisionStatus(options.status)) {
      invalid("status 不是合法的自我修订状态", { field: "status" });
    }
    const limit = options.limit === undefined ? 100 : integerAtLeast(options.limit, 1, "limit");
    const offset = options.offset === undefined ? 0 : integerAtLeast(options.offset, 0, "offset");
    if (limit > MAX_PAGE) invalid(`limit 不能超过 ${MAX_PAGE}`, { field: "limit" });
    const rows = options.status === undefined
      ? this.db.prepare(
        "SELECT * FROM sf_companion_self_revisions WHERE companion_id=? ORDER BY revision DESC LIMIT ? OFFSET ?",
      ).all(this.identity.id, limit, offset)
      : this.db.prepare(
        "SELECT * FROM sf_companion_self_revisions WHERE companion_id=? AND status=? ORDER BY revision DESC LIMIT ? OFFSET ?",
      ).all(this.identity.id, options.status, limit, offset);
    return rows.map(asRevision);
  }

  createOwnerRevision(input: CreateOwnerRevisionInput): DomainResult<CompanionSelfRevision> {
    return this.wrapWrite(() => {
      if (!isPlainRecord(input)) invalid("createOwnerRevision 输入必须为普通对象");
      exactKeys(input, [
        "actor", "expectedHeadRevision", "expectedActiveRevisionId", "activate", "content",
        "parentRevisionId", "sourceRefs", "note",
      ], "createOwnerRevision");
      const actor = this.requireActor(input.actor, "owner");
      const expectedHead = integerAtLeast(input.expectedHeadRevision, 0, "expectedHeadRevision");
      const activate = input.activate === undefined ? true : booleanValue(input.activate, "activate");
      if (activate && input.expectedActiveRevisionId === undefined) {
        invalid("activate=true 时 expectedActiveRevisionId 必填（无生效版本时传 null）", {
          field: "expectedActiveRevisionId",
        });
      }
      const expectedActive = input.expectedActiveRevisionId === undefined
        ? undefined
        : input.expectedActiveRevisionId === null
          ? null
          : canonicalId(input.expectedActiveRevisionId, "expectedActiveRevisionId");
      const content = validateContent(input.content);
      const parentInput = parseParentId(input.parentRevisionId);
      const sourceRefs = validateSourceRefs(input.sourceRefs);
      const note = optionalNote(input.note, "note");
      return inImmediateTx(this.db, () => {
        const head = this.currentHead();
        this.assertHeadCas(expectedHead, head);
        const active = this.activeRow();
        if (expectedActive !== undefined) this.assertActiveCas(expectedActive, active);
        const parentRevisionId = parentInput !== undefined ? parentInput : active ? String(active.id) : null;
        this.assertParentExists(parentRevisionId);
        this.assertSourceRefsNotTainted(sourceRefs);
        const id = this.nextRevisionId();
        const now = this.now();
        const nextRevision = head + 1;
        if (!activate) {
          return this.insertRow({
            id, revision: nextRevision, status: "draft", authorKind: "owner",
            proposedBy: actor.id, approvedBy: null, reviewedBy: null, decisionNote: note,
            content, parentRevisionId, rollbackOfRevisionId: null, sourceRefs, now,
            activatedAt: null, reviewedAt: null,
          });
        }
        if (active) this.retireActive(active, now);
        return this.insertRow({
          id, revision: nextRevision, status: "active", authorKind: "owner",
          proposedBy: actor.id, approvedBy: actor.id, reviewedBy: actor.id, decisionNote: note,
          content, parentRevisionId, rollbackOfRevisionId: null, sourceRefs, now,
          activatedAt: now, reviewedAt: now,
        });
      });
    });
  }

  proposeCompanionRevision(input: ProposeCompanionRevisionInput): DomainResult<CompanionSelfRevision> {
    return this.wrapWrite(() => {
      if (!isPlainRecord(input)) invalid("proposeCompanionRevision 输入必须为普通对象");
      exactKeys(input, [
        "actor", "expectedHeadRevision", "content", "parentRevisionId", "sourceRefs",
      ], "proposeCompanionRevision");
      const actor = this.requireActor(input.actor, "companion_model");
      const expectedHead = integerAtLeast(input.expectedHeadRevision, 0, "expectedHeadRevision");
      const content = validateContent(input.content);
      const parentInput = parseParentId(input.parentRevisionId);
      const sourceRefs = validateSourceRefs(input.sourceRefs);
      return inImmediateTx(this.db, () => {
        const head = this.currentHead();
        this.assertHeadCas(expectedHead, head);
        const active = this.activeRow();
        const parentRevisionId = parentInput !== undefined ? parentInput : active ? String(active.id) : null;
        this.assertParentExists(parentRevisionId);
        this.assertSourceRefsNotTainted(sourceRefs);
        const id = this.nextRevisionId();
        const now = this.now();
        return this.insertRow({
          id, revision: head + 1, status: "proposed", authorKind: "companion_model",
          proposedBy: actor.id, approvedBy: null, reviewedBy: null, decisionNote: null,
          content, parentRevisionId, rollbackOfRevisionId: null, sourceRefs, now,
          activatedAt: null, reviewedAt: null,
        });
      });
    });
  }

  activate(input: ActivateRevisionInput): DomainResult<CompanionSelfRevision> {
    return this.wrapWrite(() => {
      if (!isPlainRecord(input)) invalid("activate 输入必须为普通对象");
      exactKeys(input, [
        "actor", "revisionId", "expectedVersion", "expectedActiveRevisionId", "note",
      ], "activate");
      this.requireActor(input.actor, "owner");
      const revisionId = canonicalId(input.revisionId, "revisionId");
      const expectedVersion = integerAtLeast(input.expectedVersion, 1, "expectedVersion");
      if (input.expectedActiveRevisionId === undefined) invalid("expectedActiveRevisionId 必填（无生效版本时传 null）");
      const expectedActive = input.expectedActiveRevisionId === null
        ? null
        : canonicalId(input.expectedActiveRevisionId, "expectedActiveRevisionId");
      const note = input.note === undefined ? undefined : optionalNote(input.note, "note");
      return inImmediateTx(this.db, () => {
        const row = this.revisionRow(revisionId);
        if (!row) throw new CompanionSelfError("SELF_NOT_FOUND", "自我修订版本不存在", { revisionId });
        return this.activatePending(row, expectedVersion, expectedActive, note, this.now());
      });
    });
  }

  reviewProposal(input: ReviewProposalInput): DomainResult<CompanionSelfRevision> {
    return this.wrapWrite(() => {
      if (!isPlainRecord(input)) invalid("reviewProposal 输入必须为普通对象");
      exactKeys(input, [
        "actor", "revisionId", "decision", "expectedVersion", "expectedActiveRevisionId", "note",
      ], "reviewProposal");
      this.requireActor(input.actor, "owner");
      const revisionId = canonicalId(input.revisionId, "revisionId");
      if (input.decision !== "approve" && input.decision !== "reject") {
        invalid("decision 必须为 approve 或 reject", { field: "decision" });
      }
      const expectedVersion = integerAtLeast(input.expectedVersion, 1, "expectedVersion");
      if (input.expectedActiveRevisionId === undefined) invalid("expectedActiveRevisionId 必填（无生效版本时传 null）");
      const expectedActive = input.expectedActiveRevisionId === null
        ? null
        : canonicalId(input.expectedActiveRevisionId, "expectedActiveRevisionId");
      const note = input.note === undefined ? null : optionalNote(input.note, "note");
      return inImmediateTx(this.db, () => {
        const row = this.revisionRow(revisionId);
        if (!row) throw new CompanionSelfError("SELF_NOT_FOUND", "待审提案不存在", { revisionId });
        if (Number(row.version) !== expectedVersion) {
          conflict("提案版本已变化，请刷新后重试", {
            expectedVersion, actualVersion: Number(row.version),
          });
        }
        if (row.status !== "proposed") {
          conflict("只有 proposed 提案可以审阅", { revisionId, status: String(row.status) });
        }
        const now = this.now();
        if (input.decision === "approve") {
          return this.activatePending(row, expectedVersion, expectedActive, note, now);
        }
        const active = this.activeRow();
        this.assertActiveCas(expectedActive, active);
        const result = this.db.prepare(
          `UPDATE sf_companion_self_revisions
              SET status='rejected', reviewed_by=?, reviewed_at=?, decision_note=?, updated_at=?,
                  version=version+1
            WHERE id=? AND status='proposed' AND version=?`,
        ).run(this.ownerId, now, note, now, revisionId, expectedVersion);
        if (Number(result.changes) !== 1) conflict("驳回事务未命中预期版本，请重试");
        const after = this.revisionRow(revisionId);
        if (!after) throw new CompanionSelfError("SELF_CONFLICT", "驳回后无法读回版本");
        return asRevision(after);
      });
    });
  }

  withdrawProposal(input: WithdrawProposalInput): DomainResult<CompanionSelfRevision> {
    return this.wrapWrite(() => {
      if (!isPlainRecord(input)) invalid("withdrawProposal 输入必须为普通对象");
      exactKeys(input, ["actor", "revisionId", "expectedVersion", "note"], "withdrawProposal");
      const actor = this.requireActor(input.actor, "companion_model");
      const revisionId = canonicalId(input.revisionId, "revisionId");
      const expectedVersion = integerAtLeast(input.expectedVersion, 1, "expectedVersion");
      const note = input.note === undefined ? null : optionalNote(input.note, "note");
      return inImmediateTx(this.db, () => {
        const row = this.revisionRow(revisionId);
        if (!row) throw new CompanionSelfError("SELF_NOT_FOUND", "待撤回提案不存在", { revisionId });
        if (row.status !== "proposed" || row.author_kind !== "companion_model" || row.proposed_by !== actor.id) {
          conflict("只能撤回她自己尚未审阅的提案", { revisionId, status: String(row.status) });
        }
        if (Number(row.version) !== expectedVersion) {
          conflict("提案版本已变化，请刷新后重试", {
            expectedVersion, actualVersion: Number(row.version),
          });
        }
        const now = this.now();
        const result = this.db.prepare(
          `UPDATE sf_companion_self_revisions
              SET status='withdrawn', decision_note=?, updated_at=?, version=version+1
            WHERE id=? AND status='proposed' AND version=?`,
        ).run(note, now, revisionId, expectedVersion);
        if (Number(result.changes) !== 1) conflict("撤回事务未命中预期版本，请重试");
        const after = this.revisionRow(revisionId);
        if (!after) throw new CompanionSelfError("SELF_CONFLICT", "撤回后无法读回版本");
        return asRevision(after);
      });
    });
  }

  rollback(input: RollbackInput): DomainResult<CompanionSelfRevision> {
    return this.wrapWrite(() => {
      if (!isPlainRecord(input)) invalid("rollback 输入必须为普通对象");
      exactKeys(input, [
        "actor", "targetRevisionId", "expectedHeadRevision", "expectedActiveRevisionId", "note",
      ], "rollback");
      const actor = this.requireActor(input.actor, "owner");
      const targetId = canonicalId(input.targetRevisionId, "targetRevisionId");
      const expectedHead = integerAtLeast(input.expectedHeadRevision, 0, "expectedHeadRevision");
      if (input.expectedActiveRevisionId === undefined) invalid("expectedActiveRevisionId 必填（无生效版本时传 null）");
      const expectedActive = input.expectedActiveRevisionId === null
        ? null
        : canonicalId(input.expectedActiveRevisionId, "expectedActiveRevisionId");
      const note = optionalNote(input.note, "note");
      return inImmediateTx(this.db, () => {
        const head = this.currentHead();
        this.assertHeadCas(expectedHead, head);
        const active = this.activeRow();
        this.assertActiveCas(expectedActive, active);
        const targetRow = this.revisionRow(targetId);
        if (!targetRow) throw new CompanionSelfError("SELF_NOT_FOUND", "回滚目标版本不存在", { targetRevisionId: targetId });
        if (this.hasTaintedLineage(targetId)) {
          throw new CompanionSelfError("SELF_TAINTED", "回滚目标的来源已被遗忘，不能恢复。", {
            targetRevisionId: targetId,
          });
        }
        if (targetRow.status !== "retired") {
          conflict("只能回滚到已退役（曾生效）的版本；当前生效版本无需回滚", {
            targetRevisionId: targetId, status: String(targetRow.status),
          });
        }
        const target = asRevision(targetRow);
        const now = this.now();
        if (active) this.retireActive(active, now);
        const id = this.nextRevisionId();
        return this.insertRow({
          id,
          revision: head + 1,
          status: "active",
          authorKind: "owner",
          proposedBy: actor.id,
          approvedBy: actor.id,
          reviewedBy: actor.id,
          decisionNote: note,
          content: contentOf(target),
          parentRevisionId: active ? String(active.id) : null,
          rollbackOfRevisionId: target.id,
          sourceRefs: target.sourceRefs,
          now,
          activatedAt: now,
          reviewedAt: now,
        });
      });
    });
  }
}
