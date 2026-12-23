/**
 * Short-lived, single-use owner gesture capability store (control database).
 *
 * Trust boundary: `issue` and `revoke` take an `actor` that the trusted host derives from an
 * authenticated owner gesture. This module performs no HTTP/bearer authentication and must not
 * be exposed as an unauthenticated route; a long-lived bearer token can never be forwarded
 * directly into `issue`. Companion/model/bot actors are rejected by both the TypeScript contract
 * and runtime validation. The first-phase capability set is closed and excludes tools, grants,
 * policies, settings or any generic/admin permission.
 *
 * Secret handling: a 256-bit random token is generated inside `issue`; the plaintext is returned
 * once in the DomainResult and only its SHA-256 is persisted. No token or hash is logged or put
 * into error details, views or audit rows. Every capability is consumed at most once by a
 * conditional UPDATE inside BEGIN IMMEDIATE; any failed consume leaves zero state changes.
 */
import {
  COMPANION_ACTION_LIMITS,
  CompanionActionCapabilityError,
  companionActionTokenHash,
  createCompanionActionToken,
  isCompanionActionCapability,
  isCompanionActionTargetKind,
  type CompanionActionCapability,
  type CompanionActionCapabilityStatus,
  type CompanionActionCapabilityView,
  type CompanionActionRevision,
  type CompanionActionTargetKind,
  type CompanionActionTrustedOwner,
  type ConsumeCompanionActionCapabilityRequest,
  type IssueCompanionActionCapabilityInput,
  type IssueCompanionActionCapabilityResult,
} from "../domain/companion-action.ts";
import { errResult, okResult, type DomainResult } from "../domain/types.ts";
import { generateUlid, nowIso } from "../domain/ids.ts";
import { ensureMigrations } from "./migrator.ts";
import { inImmediateTx, type SqlDatabase } from "./sqlite-engine.ts";
import { strOrNull } from "./store-helpers.ts";

type Row = Record<string, unknown>;

export interface CompanionActionCapabilityStoreOptions {
  /** Host-authenticated human owner id; every capability and revoke/consume is scoped to it. */
  readonly ownerId: string;
  /** ISO timestamp source; injectable for deterministic expiry tests. */
  readonly now?: () => string;
  /** Capability id factory; defaults to `cac_<ULID>`. */
  readonly newId?: () => string;
}

export interface ListCompanionActionCapabilitiesOptions {
  readonly status?: CompanionActionCapabilityStatus;
  readonly limit?: number;
  readonly offset?: number;
}

export interface RevokeAllCompanionActionCapabilitiesResult {
  readonly revokedCount: number;
  readonly revokedIds: readonly string[];
}

export interface CompanionActionCapabilityAuditEvent {
  readonly seq: number;
  readonly capabilityId: string;
  readonly ownerId: string;
  readonly action: CompanionActionCapability;
  readonly event: "issued" | "consumed" | "revoked";
  readonly at: string;
}

const UNSAFE_TEXT = /[\u0000-\u001F\u007F-\u009F\u061C\u202A-\u202E\u2066-\u2069]/u;
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const DB_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function invalid(message: string, detail?: Readonly<Record<string, unknown>>): never {
  throw new CompanionActionCapabilityError("CAPABILITY_INVALID", message, detail);
}

function forbidden(message: string): never {
  throw new CompanionActionCapabilityError("CAPABILITY_FORBIDDEN", message);
}

function conflict(message: string): never {
  throw new CompanionActionCapabilityError("CAPABILITY_CONFLICT", message);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function exactKeys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) invalid(`${label} 含未知字段`, { field: label, key: String(key).slice(0, 64) });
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
  if (options.canonical && value !== value.trim()) invalid(`${field} 首尾不能含空白`, { field });
  const normalized = options.canonical ? value : value.trim();
  if (normalized.length === 0) invalid(`${field} 不能为空`, { field });
  if (normalized.length > max) invalid(`${field} 长度不能超过 ${max} 字符`, { field, max });
  return normalized;
}

function canonicalId(value: unknown, max: number, field: string): string {
  const id = text(value, max, field, { canonical: true });
  if (/\s/u.test(id)) invalid(`${field} 不能包含空白`, { field });
  return id;
}

function parseAction(value: unknown): CompanionActionCapability {
  if (!isCompanionActionCapability(value)) {
    invalid("action 不在 Companion action 白名单内", { field: "action" });
  }
  return value;
}

function parseTargetKind(value: unknown): CompanionActionTargetKind {
  if (!isCompanionActionTargetKind(value)) {
    invalid("target.kind 不在 Companion action target 白名单内", { field: "target.kind" });
  }
  return value;
}

function parseRevision(value: unknown): CompanionActionRevision {
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value <= 0) {
      invalid("targetRevision 必须为正整数或非空字符串", { field: "targetRevision" });
    }
    return value;
  }
  if (typeof value === "string") {
    return text(value, COMPANION_ACTION_LIMITS.maxRevisionLength, "targetRevision", { canonical: true });
  }
  invalid("targetRevision 必须为正整数或非空字符串", { field: "targetRevision" });
}

function revisionKey(revision: CompanionActionRevision): string {
  return typeof revision === "number" ? `n:${String(revision)}` : `s:${revision}`;
}

function decodeRevision(key: string): CompanionActionRevision {
  if (key.startsWith("n:")) {
    const parsed = Number(key.slice(2));
    if (!Number.isSafeInteger(parsed) || parsed <= 0) conflict("capability 目标修订数据损坏");
    return parsed;
  }
  if (key.startsWith("s:") && key.length > 2) return key.slice(2);
  conflict("capability 目标修订数据损坏");
}

function parseOptionalCanonicalId(value: unknown, max: number, field: string): string | null {
  if (value === undefined || value === null) return null;
  return canonicalId(value, max, field);
}

function parseIso(value: unknown, field: string): { readonly iso: string; readonly ms: number } {
  if (typeof value !== "string") invalid(`${field} 必须为 ISO 时间字符串`, { field });
  const trimmed = value.trim();
  if (
    trimmed.length === 0
    || trimmed.length > 64
    || !trimmed.isWellFormed()
    || UNSAFE_TEXT.test(trimmed)
    || !ISO_TIMESTAMP.test(trimmed)
  ) {
    invalid(`${field} 必须为合法 ISO 时间字符串`, { field });
  }
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) invalid(`${field} 必须为合法 ISO 时间字符串`, { field });
  const iso = new Date(ms).toISOString();
  if (!DB_TIMESTAMP.test(iso)) invalid(`${field} 超出可表示时间范围`, { field });
  return { iso, ms };
}

function parseTtl(value: unknown): number {
  if (value === undefined) return COMPANION_ACTION_LIMITS.defaultTtlSeconds;
  const { minTtlSeconds, maxTtlSeconds } = COMPANION_ACTION_LIMITS;
  if (
    typeof value !== "number"
    || !Number.isSafeInteger(value)
    || value < minTtlSeconds
    || value > maxTtlSeconds
  ) {
    invalid(`ttlSeconds 必须为 ${minTtlSeconds}..${maxTtlSeconds} 的整数秒`, {
      field: "ttlSeconds",
      min: minTtlSeconds,
      max: maxTtlSeconds,
    });
  }
  return value;
}

function parseRevokeReason(value: unknown): string {
  if (value === undefined) return "owner_revoked";
  return text(value, COMPANION_ACTION_LIMITS.maxRevokeReasonLength, "reason");
}

function parseToken(value: unknown): string {
  if (typeof value !== "string") invalid("token 必须为字符串", { field: "token" });
  if (!value.isWellFormed()) invalid("token 非法", { field: "token" });
  if (value.length === 0 || value.length > COMPANION_ACTION_LIMITS.maxTokenLength) {
    invalid("token 长度无效", { field: "token" });
  }
  if (UNSAFE_TEXT.test(value) || /\s/u.test(value)) invalid("token 含非法字符", { field: "token" });
  return value;
}

function parseOwnerActor(
  raw: unknown,
  expectedOwnerId: string,
  field: string,
): CompanionActionTrustedOwner {
  if (!isPlainRecord(raw)) invalid(`${field} 必须为普通对象`, { field });
  if (raw.kind !== "owner") forbidden("只有受信主人手势可以签发或撤销 Companion action capability");
  exactKeys(raw, ["kind", "ownerId"], field);
  const ownerId = canonicalId(raw.ownerId, COMPANION_ACTION_LIMITS.maxOwnerIdLength, `${field}.ownerId`);
  if (ownerId !== expectedOwnerId) forbidden("actor.ownerId 与受信宿主绑定的 owner 不一致");
  return { kind: "owner", ownerId };
}

function statusOfRow(row: Row, nowMs: number): CompanionActionCapabilityStatus {
  if (row.consumed_at !== null && row.consumed_at !== undefined) return "consumed";
  if (row.revoked_at !== null && row.revoked_at !== undefined) return "revoked";
  const expiresMs = Date.parse(String(row.expires_at));
  return Number.isFinite(expiresMs) && nowMs >= expiresMs ? "expired" : "active";
}

/** Explicit allow-list projection: never spreads a DB row and never selects token_hash. */
function asView(row: Row, nowMs: number): CompanionActionCapabilityView {
  const action = String(row.action);
  const targetKind = String(row.target_kind);
  if (!isCompanionActionCapability(action) || !isCompanionActionTargetKind(targetKind)) {
    conflict("capability 数据损坏");
  }
  const outcome = row.consumed_outcome === "allowed" ? "allowed" : null;
  return {
    id: String(row.id),
    ownerId: String(row.owner_id),
    action,
    target: {
      kind: targetKind,
      id: String(row.target_id),
      revision: decodeRevision(String(row.target_revision)),
      bubbleId: strOrNull(row.bubble_id),
    },
    issuedBy: { kind: "owner", id: String(row.issued_by_id) },
    nonce: strOrNull(row.nonce),
    createdAt: String(row.created_at),
    expiresAt: String(row.expires_at),
    consumedAt: strOrNull(row.consumed_at),
    consumedOutcome: outcome,
    revokedAt: strOrNull(row.revoked_at),
    revokeReason: strOrNull(row.revoke_reason),
    version: Number(row.version),
    status: statusOfRow(row, nowMs),
  };
}

function integerAtLeast(value: unknown, min: number, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) {
    invalid(`${field} 必须为不小于 ${min} 的整数`, { field });
  }
  return value;
}

export class CompanionActionCapabilityStore {
  private readonly db: SqlDatabase;
  private readonly ownerId: string;
  private readonly now: () => string;
  private readonly newId: () => string;

  constructor(db: SqlDatabase, options: CompanionActionCapabilityStoreOptions) {
    if (!options || typeof options !== "object") invalid("CompanionActionCapabilityStore options 缺失");
    if (options.now !== undefined && typeof options.now !== "function") invalid("now 必须为函数");
    if (options.newId !== undefined && typeof options.newId !== "function") invalid("newId 必须为函数");
    this.db = db;
    this.ownerId = canonicalId(options.ownerId, COMPANION_ACTION_LIMITS.maxOwnerIdLength, "ownerId");
    this.now = options.now ?? nowIso;
    this.newId = options.newId ?? (() => `cac_${generateUlid()}`);
    ensureMigrations(this.db, "control");
  }

  /** Bound owner id (read-only). The host service verifies both stores share the "owner" actor. */
  getOwnerId(): string {
    return this.ownerId;
  }

  private wrapWrite<T>(work: () => T): DomainResult<T> {
    try {
      return okResult(work());
    } catch (error) {
      if (error instanceof CompanionActionCapabilityError) {
        return errResult(error.code, error.message, error.detail);
      }
      return errResult(
        "CAPABILITY_STORAGE_FAILED",
        error instanceof Error ? error.message : "Companion action capability storage failed",
      );
    }
  }

  private clockNow(): { readonly iso: string; readonly ms: number } {
    return parseIso(this.now(), "clock.now");
  }

  private insertAudit(
    capabilityId: string,
    ownerId: string,
    action: CompanionActionCapability,
    event: "issued" | "consumed" | "revoked",
    at: string,
  ): void {
    this.db.prepare(
      "INSERT INTO sf_companion_action_capability_audit(capability_id, owner_id, action, event, at) VALUES (?,?,?,?,?)",
    ).run(capabilityId, ownerId, action, event, at);
  }

  /**
   * Issue one capability. Only the trusted host/owner UI may call this after authenticating the
   * owner; the returned plaintext token is shown once and is never stored in plaintext or logged.
   */
  issue(input: IssueCompanionActionCapabilityInput): DomainResult<IssueCompanionActionCapabilityResult> {
    return this.wrapWrite(() => {
      if (!isPlainRecord(input)) invalid("issue 输入必须为普通对象");
      exactKeys(input, ["actor", "action", "target", "ttlSeconds", "nonce"], "issue");
      const actor = parseOwnerActor(input.actor, this.ownerId, "actor");
      const action = parseAction(input.action);
      if (!isPlainRecord(input.target)) invalid("target 必须为普通对象", { field: "target" });
      exactKeys(input.target, ["kind", "id", "revision", "bubbleId"], "target");
      const targetKind = parseTargetKind(input.target.kind);
      const targetId = canonicalId(input.target.id, COMPANION_ACTION_LIMITS.maxTargetIdLength, "target.id");
      const revision = parseRevision(input.target.revision);
      const bubbleId = parseOptionalCanonicalId(input.target.bubbleId, COMPANION_ACTION_LIMITS.maxBubbleIdLength, "target.bubbleId");
      const ttlSeconds = parseTtl(input.ttlSeconds);
      const nonce = parseOptionalCanonicalId(input.nonce, COMPANION_ACTION_LIMITS.maxNonceLength, "nonce");
      const created = this.clockNow();
      const expiresAt = new Date(created.ms + ttlSeconds * 1000).toISOString();
      if (!DB_TIMESTAMP.test(expiresAt)) invalid("ttlSeconds 超出可表示时间范围", { field: "ttlSeconds" });
      const id = canonicalId(this.newId(), COMPANION_ACTION_LIMITS.maxIdLength, "capabilityId");
      const { token, tokenHash } = createCompanionActionToken();
      return inImmediateTx(this.db, () => {
        this.db.prepare(
          `INSERT INTO sf_companion_action_capabilities(
             id, owner_id, action, target_kind, target_id, target_revision, bubble_id,
             issued_by_kind, issued_by_id, nonce, token_hash, ttl_seconds,
             created_at, expires_at, consumed_at, consumed_outcome, revoked_at, revoke_reason, version
           ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,NULL,NULL,NULL,1)`,
        ).run(
          id,
          actor.ownerId,
          action,
          targetKind,
          targetId,
          revisionKey(revision),
          bubbleId,
          "owner",
          actor.ownerId,
          nonce,
          tokenHash,
          ttlSeconds,
          created.iso,
          expiresAt,
        );
        this.insertAudit(id, actor.ownerId, action, "issued", created.iso);
        return { capabilityId: id, token, expiresAt };
      });
    });
  }

  /**
   * Atomically consume one capability for the exact action/target/revision/bubble binding.
   * Every failure path throws inside the immediate transaction before any UPDATE, so a wrong
   * binding, expired, revoked or already-used token never consumes or mutates the record.
   */
  consume(
    token: string,
    request: ConsumeCompanionActionCapabilityRequest,
  ): DomainResult<CompanionActionCapabilityView> {
    return this.wrapWrite(() => {
      const parsedToken = parseToken(token);
      if (!isPlainRecord(request)) invalid("consume request 必须为普通对象");
      exactKeys(request, ["action", "target", "targetRevision", "bubbleId", "now"], "request");
      const action = parseAction(request.action);
      if (!isPlainRecord(request.target)) invalid("request.target 必须为普通对象", { field: "request.target" });
      exactKeys(request.target, ["kind", "id"], "request.target");
      const targetKind = parseTargetKind(request.target.kind);
      const targetId = canonicalId(request.target.id, COMPANION_ACTION_LIMITS.maxTargetIdLength, "request.target.id");
      const revision = parseRevision(request.targetRevision);
      const bubbleId = parseOptionalCanonicalId(request.bubbleId, COMPANION_ACTION_LIMITS.maxBubbleIdLength, "request.bubbleId");
      const effectiveNow = request.now === undefined ? this.clockNow() : parseIso(request.now, "request.now");
      const tokenHash = companionActionTokenHash(parsedToken);
      return inImmediateTx(this.db, () => {
        const row = this.db.prepare(
          "SELECT * FROM sf_companion_action_capabilities WHERE token_hash=?",
        ).get(tokenHash);
        if (!row) throw new CompanionActionCapabilityError("CAPABILITY_NOT_FOUND", "capability 不存在或凭证无效");
        if (String(row.owner_id) !== this.ownerId) {
          throw new CompanionActionCapabilityError("CAPABILITY_FORBIDDEN", "capability 不属于当前绑定的主人");
        }
        if (row.consumed_at !== null && row.consumed_at !== undefined) {
          throw new CompanionActionCapabilityError("CAPABILITY_ALREADY_USED", "capability 已使用，不能重放");
        }
        if (String(row.action) !== action) {
          throw new CompanionActionCapabilityError("CAPABILITY_ACTION_MISMATCH", "capability 绑定的动作不匹配");
        }
        if (String(row.target_kind) !== targetKind || String(row.target_id) !== targetId) {
          throw new CompanionActionCapabilityError("CAPABILITY_TARGET_MISMATCH", "capability 绑定的目标不匹配", {
            field: "target",
          });
        }
        if (String(row.target_revision) !== revisionKey(revision)) {
          throw new CompanionActionCapabilityError("CAPABILITY_TARGET_MISMATCH", "capability 绑定的目标修订不匹配", {
            field: "targetRevision",
          });
        }
        if (strOrNull(row.bubble_id) !== bubbleId) {
          throw new CompanionActionCapabilityError("CAPABILITY_TARGET_MISMATCH", "capability 绑定的气泡不匹配", {
            field: "bubbleId",
          });
        }
        if (row.revoked_at !== null && row.revoked_at !== undefined) {
          throw new CompanionActionCapabilityError("CAPABILITY_REVOKED", "capability 已撤销");
        }
        const expiresMs = Date.parse(String(row.expires_at));
        if (!Number.isFinite(expiresMs)) conflict("capability 到期时间损坏");
        if (effectiveNow.ms >= expiresMs) {
          throw new CompanionActionCapabilityError("CAPABILITY_EXPIRED", "capability 已过期", {
            expiresAt: String(row.expires_at),
          });
        }
        const result = this.db.prepare(
          `UPDATE sf_companion_action_capabilities
              SET consumed_at=?, consumed_outcome='allowed', version=version+1
            WHERE id=? AND consumed_at IS NULL AND revoked_at IS NULL AND version=?`,
        ).run(effectiveNow.iso, String(row.id), Number(row.version));
        if (Number(result.changes) !== 1) conflict("capability 在事务中发生变化，请重试");
        const after = this.db.prepare(
          "SELECT * FROM sf_companion_action_capabilities WHERE id=?",
        ).get(String(row.id));
        if (!after) conflict("capability 消费后无法读回");
        this.insertAudit(String(row.id), this.ownerId, action, "consumed", effectiveNow.iso);
        return asView(after, effectiveNow.ms);
      });
    });
  }

  /** Revoke one unconsumed capability by id for the bound owner; consumed rows cannot be revoked. */
  revoke(
    id: string,
    ownerTrusted: CompanionActionTrustedOwner,
    reason?: string,
  ): DomainResult<CompanionActionCapabilityView> {
    return this.wrapWrite(() => {
      const actor = parseOwnerActor(ownerTrusted, this.ownerId, "ownerTrusted");
      const capabilityId = canonicalId(id, COMPANION_ACTION_LIMITS.maxIdLength, "capabilityId");
      const revokeReason = parseRevokeReason(reason);
      const now = this.clockNow();
      return inImmediateTx(this.db, () => {
        const row = this.db.prepare(
          "SELECT * FROM sf_companion_action_capabilities WHERE id=?",
        ).get(capabilityId);
        if (!row || String(row.owner_id) !== actor.ownerId) {
          throw new CompanionActionCapabilityError("CAPABILITY_NOT_FOUND", "capability 不存在");
        }
        if (row.consumed_at !== null && row.consumed_at !== undefined) {
          throw new CompanionActionCapabilityError("CAPABILITY_ALREADY_USED", "capability 已使用，不能撤销");
        }
        if (row.revoked_at !== null && row.revoked_at !== undefined) {
          throw new CompanionActionCapabilityError("CAPABILITY_REVOKED", "capability 已撤销");
        }
        const result = this.db.prepare(
          `UPDATE sf_companion_action_capabilities
              SET revoked_at=?, revoke_reason=?, version=version+1
            WHERE id=? AND owner_id=? AND consumed_at IS NULL AND revoked_at IS NULL AND version=?`,
        ).run(now.iso, revokeReason, capabilityId, actor.ownerId, Number(row.version));
        if (Number(result.changes) !== 1) conflict("capability 在事务中发生变化，请重试");
        const after = this.db.prepare(
          "SELECT * FROM sf_companion_action_capabilities WHERE id=?",
        ).get(capabilityId);
        if (!after) conflict("capability 撤销后无法读回");
        this.insertAudit(capabilityId, actor.ownerId, String(row.action) as CompanionActionCapability, "revoked", now.iso);
        return asView(after, now.ms);
      });
    });
  }

  /** Revoke every unconsumed, unrevoked capability owned by the bound owner in one transaction. */
  revokeAllForOwner(
    ownerTrusted: CompanionActionTrustedOwner,
    reason?: string,
  ): DomainResult<RevokeAllCompanionActionCapabilitiesResult> {
    return this.wrapWrite(() => {
      const actor = parseOwnerActor(ownerTrusted, this.ownerId, "ownerTrusted");
      const revokeReason = parseRevokeReason(reason);
      const now = this.clockNow();
      return inImmediateTx(this.db, () => {
        const rows = this.db.prepare(
          `SELECT id, action, version FROM sf_companion_action_capabilities
            WHERE owner_id=? AND consumed_at IS NULL AND revoked_at IS NULL
            ORDER BY created_at ASC, id ASC`,
        ).all(actor.ownerId);
        const revokedIds: string[] = [];
        for (const row of rows) {
          const id = String(row.id);
          const result = this.db.prepare(
            `UPDATE sf_companion_action_capabilities
                SET revoked_at=?, revoke_reason=?, version=version+1
              WHERE id=? AND owner_id=? AND consumed_at IS NULL AND revoked_at IS NULL AND version=?`,
          ).run(now.iso, revokeReason, id, actor.ownerId, Number(row.version));
          if (Number(result.changes) !== 1) conflict("capability 在事务中发生变化，请重试");
          this.insertAudit(id, actor.ownerId, String(row.action) as CompanionActionCapability, "revoked", now.iso);
          revokedIds.push(id);
        }
        return { revokedCount: revokedIds.length, revokedIds };
      });
    });
  }

  /** Safe view by id for the bound owner; never includes token or token_hash. */
  get(id: string): CompanionActionCapabilityView | null {
    let capabilityId: string;
    try {
      capabilityId = canonicalId(id, COMPANION_ACTION_LIMITS.maxIdLength, "capabilityId");
    } catch {
      return null;
    }
    const row = this.db.prepare(
      "SELECT * FROM sf_companion_action_capabilities WHERE id=? AND owner_id=?",
    ).get(capabilityId, this.ownerId);
    return row ? asView(row, this.clockNow().ms) : null;
  }

  /** Alias of `get` for callers that want an explicit read-only inspection method. */
  inspect(id: string): CompanionActionCapabilityView | null {
    return this.get(id);
  }

  /** List this owner's capabilities (all statuses by default), newest first; safe projections only. */
  list(options: ListCompanionActionCapabilitiesOptions = {}): CompanionActionCapabilityView[] {
    if (!isPlainRecord(options)) invalid("list options 必须为普通对象");
    exactKeys(options, ["status", "limit", "offset"], "list options");
    if (
      options.status !== undefined
      && options.status !== "active"
      && options.status !== "consumed"
      && options.status !== "revoked"
      && options.status !== "expired"
    ) {
      invalid("status 不是合法的 capability 状态", { field: "status" });
    }
    const limit = options.limit === undefined ? 100 : integerAtLeast(options.limit, 1, "limit");
    if (limit > COMPANION_ACTION_LIMITS.maxPageSize) {
      invalid(`limit 不能超过 ${COMPANION_ACTION_LIMITS.maxPageSize}`, { field: "limit" });
    }
    const offset = options.offset === undefined ? 0 : integerAtLeast(options.offset, 0, "offset");
    const nowMs = this.clockNow().ms;
    const all = this.db.prepare(
      "SELECT * FROM sf_companion_action_capabilities WHERE owner_id=? ORDER BY created_at DESC, id DESC",
    ).all(this.ownerId).map((row) => asView(row, nowMs));
    const filtered = options.status === undefined ? all : all.filter((view) => view.status === options.status);
    return filtered.slice(offset, offset + limit);
  }

  /** Read-only append-only audit trail for this owner; contains no token or token hash. */
  listAudit(capabilityId?: string): CompanionActionCapabilityAuditEvent[] {
    const idFilter = capabilityId === undefined
      ? null
      : canonicalId(capabilityId, COMPANION_ACTION_LIMITS.maxIdLength, "capabilityId");
    const rows = idFilter === null
      ? this.db.prepare(
        "SELECT * FROM sf_companion_action_capability_audit WHERE owner_id=? ORDER BY seq ASC",
      ).all(this.ownerId)
      : this.db.prepare(
        "SELECT * FROM sf_companion_action_capability_audit WHERE owner_id=? AND capability_id=? ORDER BY seq ASC",
      ).all(this.ownerId, idFilter);
    return rows.map((row) => ({
      seq: Number(row.seq),
      capabilityId: String(row.capability_id),
      ownerId: String(row.owner_id),
      action: String(row.action) as CompanionActionCapability,
      event: String(row.event) as CompanionActionCapabilityAuditEvent["event"],
      at: String(row.at),
    }));
  }
}
