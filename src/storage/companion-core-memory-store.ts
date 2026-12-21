/**
 * Companion core memory store (control database).
 *
 * The store owns the small, standing core about the owner, the relationship, explicit
 * agreements, preferences and boundaries. It deliberately does NOT store episodic/fact memory,
 * touch sf_companion_records, FTS, threads, the Companion profile, self-revisions, action
 * capabilities or attempts, and it never injects anything into prompts. `effectiveForContext()`
 * only returns a deterministic read model for a later ContextAssembler wiring phase.
 *
 * Trust boundary: the host authenticates the surface before constructing this store. The store
 * is bound to one host-authenticated `ownerId` (persisted on first open; a later mismatching
 * ownerId throws). Owner-surface methods (`createOwnerEntry`, `approveProposal`,
 * `rejectProposal`, `retireOwnerEntry`) must only be wired to the owner surface; the companion
 * surface is limited to `proposeFromCompanion` / `withdrawProposal`. No input field can select
 * authorKind, proposedBy, approvedBy, status or ownerId: those are chosen by the method and the
 * store binding (and forged authority fields are rejected with CORE_MEMORY_FORBIDDEN).
 *
 * Every write returns the repository's DomainResult envelope; expected validation,
 * authorization, quota, CAS/state and not-found failures never throw. Reads return plain values.
 */
import {
  COMPANION_CORE_MEMORY_LIMITS,
  CompanionCoreMemoryError,
  isCompanionCoreMemoryCategory,
  type CompanionCoreMemoryAuthorKind,
  type CompanionCoreMemoryCategory,
  type CompanionCoreMemoryContext,
  type CompanionCoreMemoryContextItem,
  type CompanionCoreMemoryEntry,
  type CompanionCoreMemoryStatus,
} from "../domain/companion-core-memory.ts";
import { errResult, okResult, type DomainResult } from "../domain/types.ts";
import { generateUlid, nowIso } from "../domain/ids.ts";
import { ensureMigrations } from "./migrator.ts";
import { inImmediateTx, type SqlDatabase } from "./sqlite-engine.ts";
import { registerStoreDatabase } from "./store-database.ts";
import { strOrNull } from "./store-helpers.ts";

type Row = Record<string, unknown>;

export interface CompanionCoreMemoryStoreOptions {
  /** Host-authenticated human owner id; persisted once and required to match on later opens. */
  readonly ownerId: string;
  /**
   * Identity recorded as `proposedBy` on companion_model proposals. Fixed by the trusted host;
   * it must differ from ownerId. Defaults to "companion_model" when no Companion id is supplied.
   */
  readonly companionId?: string;
  /** ISO UTC timestamp source; injectable for deterministic tests. Must return canonical UTC. */
  readonly now?: () => string;
  /** Entry id factory; defaults to `cm_<ULID>`. */
  readonly newId?: () => string;
}

export interface CreateOwnerCoreMemoryInput {
  readonly text: string;
  readonly category: CompanionCoreMemoryCategory;
  readonly sourceRefs?: readonly string[];
  /** Optional current active entry to replace atomically (retire old, insert new active). */
  readonly supersedesId?: string | null;
  readonly now?: string;
}

export interface ProposeCompanionCoreMemoryInput {
  readonly text: string;
  readonly category: CompanionCoreMemoryCategory;
  readonly sourceRefs?: readonly string[];
  readonly now?: string;
}

export interface ApproveCoreMemoryProposalOptions {
  /** Optional optimistic token observed from the proposed row; mismatch is CORE_MEMORY_CONFLICT. */
  readonly expectedVersion?: number;
  /** Optional current active entry this proposal should replace atomically upon approval. */
  readonly supersedesId?: string | null;
  readonly now?: string;
}

export interface RejectCoreMemoryProposalOptions {
  readonly reason?: string | null;
  readonly expectedVersion?: number;
  readonly now?: string;
}

export interface WithdrawCoreMemoryProposalOptions {
  readonly expectedVersion?: number;
  readonly now?: string;
}

export interface RetireCoreMemoryEntryOptions {
  readonly reason?: string | null;
  readonly expectedVersion?: number;
  readonly now?: string;
}

export interface CompanionCoreMemoryListOptions {
  readonly category?: CompanionCoreMemoryCategory;
}

export interface CompanionCoreMemoryHistoryOptions {
  readonly category?: CompanionCoreMemoryCategory;
  readonly limit?: number;
  readonly offset?: number;
}

export interface CompanionCoreMemoryTerminalPage {
  readonly entries: CompanionCoreMemoryEntry[];
  readonly total: number;
}

const LIMITS = COMPANION_CORE_MEMORY_LIMITS;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
/** C0/C1 controls, NUL, bidi overrides/isolates, zero-width and line/paragraph separators. */
const UNSAFE_TEXT = /[\u0000-\u001F\u007F-\u009F\u061C\u200B-\u200F\u2028\u2029\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/u;
const UNICODE_SPACES = /[\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000]+/gu;
const ACTIVE_ORDER = "category ASC, created_at ASC, id ASC";
const HISTORY_ORDER = "created_at DESC, id DESC";
const PENDING_ORDER = "created_at ASC, id ASC";
const FORGED_AUTHORITY_KEYS: ReadonlySet<string> = new Set([
  "actor", "role", "author", "authorKind", "author_kind", "proposedBy", "proposed_by",
  "approvedBy", "approved_by", "ownerId", "owner_id", "status", "version", "createdAt",
  "created_at", "updatedAt", "updated_at", "activatedAt", "activated_at", "retiredAt",
  "retired_at", "id",
]);

function invalid(message: string, detail?: Readonly<Record<string, unknown>>): never {
  throw new CompanionCoreMemoryError("CORE_MEMORY_INVALID", message, detail);
}

function forbidden(message: string, detail?: Readonly<Record<string, unknown>>): never {
  throw new CompanionCoreMemoryError("CORE_MEMORY_FORBIDDEN", message, detail);
}

function conflict(message: string, detail?: Readonly<Record<string, unknown>>): never {
  throw new CompanionCoreMemoryError("CORE_MEMORY_CONFLICT", message, detail);
}

function notFound(message: string, detail?: Readonly<Record<string, unknown>>): never {
  throw new CompanionCoreMemoryError("CORE_MEMORY_NOT_FOUND", message, detail);
}

function quotaExceeded(message: string, detail?: Readonly<Record<string, unknown>>): never {
  throw new CompanionCoreMemoryError("CORE_MEMORY_QUOTA_EXCEEDED", message, detail);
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

/** Identity/status/timeline fields are chosen by the store, never by caller input. */
function rejectForgedAuthority(value: Record<string, unknown>, label: string): void {
  for (const key of Object.keys(value)) {
    if (FORGED_AUTHORITY_KEYS.has(key)) {
      forbidden(`${label} 不接受调用方指定 ${key}；作者、审批、状态与时间线只能由存储写入`, {
        field: `${label}.${key}`,
        key,
      });
    }
  }
}

function codePointLength(value: string): number {
  let count = 0;
  for (const _ of value) count += 1;
  return count;
}

function canonicalId(value: unknown, field: string): string {
  if (typeof value !== "string") invalid(`${field} 必须为字符串`, { field });
  if (!value.isWellFormed()) invalid(`${field} 包含非法 UTF-16`, { field });
  if (UNSAFE_TEXT.test(value)) invalid(`${field} 包含控制字符或方向覆盖字符`, { field });
  if (value.length === 0 || value.length > LIMITS.maxIdChars) {
    invalid(`${field} 长度必须为 1..${LIMITS.maxIdChars}`, { field });
  }
  if (value !== value.trim() || /\s/u.test(value)) invalid(`${field} 不能包含首尾或内部空白`, { field });
  return value;
}

function optionalId(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null;
  return canonicalId(value, field);
}

function canonicalIso(value: unknown, field: string): string {
  if (typeof value !== "string" || !ISO_UTC.test(value)) {
    invalid(`${field} 必须为 UTC ISO 时间（YYYY-MM-DDTHH:MM:SS.sssZ）`, { field });
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || new Date(ms).toISOString() !== value) {
    invalid(`${field} 不是有效的 UTC 时间`, { field });
  }
  return value;
}

/**
 * Canonical single-line text: NFC, unsafe controls/bidi/zero-width rejected, Unicode spaces and
 * repeated ASCII spaces collapsed to one space, trimmed, and bounded in code points.
 */
function canonicalText(value: unknown, max: number, field: string): string {
  if (typeof value !== "string") invalid(`${field} 必须为字符串`, { field });
  if (!value.isWellFormed()) invalid(`${field} 包含非法 UTF-16`, { field });
  if (UNSAFE_TEXT.test(value)) invalid(`${field} 包含控制字符、零宽字符或方向覆盖字符`, { field });
  const normalized = value.normalize("NFC").replace(UNICODE_SPACES, " ").replace(/ +/g, " ").trim();
  if (normalized.length === 0) invalid(`${field} 不能为空`, { field });
  if (codePointLength(normalized) > max) {
    invalid(`${field} 长度不能超过 ${max} 字符`, { field, max });
  }
  return normalized;
}

function validateCategory(value: unknown, field = "category"): CompanionCoreMemoryCategory {
  if (!isCompanionCoreMemoryCategory(value)) {
    invalid(`${field} 不是合法的核心记忆分类`, { field });
  }
  return value;
}

function validateDecisionNote(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null;
  return canonicalText(value, LIMITS.maxDecisionNoteChars, field);
}

function validateSourceRefs(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) invalid("sourceRefs 必须为字符串数组", { field: "sourceRefs" });
  if (value.length > LIMITS.maxSourceRefs) {
    invalid(`sourceRefs 最多 ${LIMITS.maxSourceRefs} 项`, { field: "sourceRefs" });
  }
  const refs: string[] = [];
  for (let i = 0; i < value.length; i += 1) {
    const field = `sourceRefs[${i}]`;
    const entry: unknown = value[i];
    if (typeof entry !== "string") invalid(`${field} 必须为字符串`, { field });
    if (!entry.isWellFormed()) invalid(`${field} 包含非法 UTF-16`, { field });
    if (UNSAFE_TEXT.test(entry)) invalid(`${field} 包含控制字符、零宽字符或方向覆盖字符`, { field });
    if (entry.length === 0 || entry !== entry.trim()) invalid(`${field} 不能为空且首尾不能含空白`, { field });
    if (/\s{2,}/u.test(entry)) invalid(`${field} 不能包含连续空白`, { field });
    if (codePointLength(entry) > LIMITS.maxSourceRefChars) {
      invalid(`${field} 长度不能超过 ${LIMITS.maxSourceRefChars} 字符`, { field });
    }
    refs.push(entry);
  }
  if (JSON.stringify(refs).length > LIMITS.sourceRefsJsonMaxChars) {
    invalid("sourceRefs 序列化后过长", { field: "sourceRefs" });
  }
  return refs;
}

function parseSourceRefs(raw: unknown): string[] {
  try {
    const parsed: unknown = JSON.parse(String(raw));
    if (!Array.isArray(parsed) || parsed.some((entry) => typeof entry !== "string")) {
      throw new Error("not a string array");
    }
    return parsed as string[];
  } catch {
    throw new CompanionCoreMemoryError("CORE_MEMORY_CONFLICT", "core memory sourceRefs 数据损坏");
  }
}

function asEntry(row: Row): CompanionCoreMemoryEntry {
  return {
    id: String(row.id),
    ownerId: String(row.owner_id),
    category: String(row.category) as CompanionCoreMemoryCategory,
    text: String(row.text),
    sourceRefs: parseSourceRefs(row.source_refs_json),
    authorKind: String(row.author_kind) as CompanionCoreMemoryAuthorKind,
    proposedBy: String(row.proposed_by),
    approvedBy: strOrNull(row.approved_by),
    status: String(row.status) as CompanionCoreMemoryStatus,
    version: Number(row.version),
    supersedesId: strOrNull(row.supersedes_id),
    decisionNote: strOrNull(row.decision_note),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    activatedAt: strOrNull(row.activated_at),
    retiredAt: strOrNull(row.retired_at),
  };
}

function optionalVersion(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    invalid("expectedVersion 必须为不小于 1 的整数", { field: "expectedVersion" });
  }
  return value;
}

function integerAtLeast(value: unknown, min: number, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) {
    invalid(`${field} 必须为不小于 ${min} 的整数`, { field });
  }
  return value;
}

function optionalPlainRecord(value: unknown, label: string): Record<string, unknown> {
  if (value === undefined) return {};
  if (!isPlainRecord(value)) invalid(`${label} 选项必须为普通对象`, { field: label });
  return value;
}

export class CompanionCoreMemoryStore {
  private readonly db: SqlDatabase;
  private readonly ownerId: string;
  private readonly companionId: string;
  private readonly now: () => string;
  private readonly newId: () => string;
  private readonly boundAt: string;

  constructor(db: SqlDatabase, options: CompanionCoreMemoryStoreOptions) {
    if (!isPlainRecord(options)) invalid("CompanionCoreMemoryStore options 缺失或不是普通对象");
    if (options.now !== undefined && typeof options.now !== "function") invalid("now 必须为函数");
    if (options.newId !== undefined && typeof options.newId !== "function") invalid("newId 必须为函数");
    this.db = db;
    this.ownerId = canonicalId(options.ownerId, "ownerId");
    this.companionId = options.companionId === undefined
      ? "companion_model"
      : canonicalId(options.companionId, "companionId");
    if (this.companionId === this.ownerId) {
      invalid("companionId 不能等于 ownerId；她与主人必须可区分", { field: "companionId" });
    }
    this.now = options.now ?? nowIso;
    this.newId = options.newId ?? (() => `cm_${generateUlid()}`);
    this.boundAt = this.initialize();
    registerStoreDatabase(this, db);
  }

  /**
   * Persists the owner binding once, inside an immediate transaction. Reopening with a different
   * ownerId (or when the existing sf_companion_identity row names another owner) is rejected;
   * existing rows are never rewritten. Existing Companion profile/self tables are only read.
   */
  private initialize(): string {
    ensureMigrations(this.db, "control");
    return inImmediateTx(this.db, () => {
      const identity = this.db.prepare(
        "SELECT owner_id FROM sf_companion_identity WHERE singleton=1",
      ).get();
      if (identity && String(identity.owner_id) !== this.ownerId) {
        conflict("核心记忆的 ownerId 与已绑定的 Companion 主人身份不一致", {
          boundOwnerId: String(identity.owner_id),
          suppliedOwnerId: this.ownerId,
        });
      }
      const existing = this.db.prepare(
        "SELECT owner_id, bound_at FROM sf_companion_core_memory_binding WHERE singleton=1",
      ).get();
      if (existing) {
        if (String(existing.owner_id) !== this.ownerId) {
          conflict("核心记忆已绑定到其他主人，不能以该 ownerId 打开", {
            boundOwnerId: String(existing.owner_id),
            suppliedOwnerId: this.ownerId,
          });
        }
        return canonicalIso(existing.bound_at, "bound_at");
      }
      const stray = this.db.prepare("SELECT id FROM sf_companion_core_memory LIMIT 1").get();
      if (stray) conflict("核心记忆存在条目但缺少主人绑定，拒绝打开");
      const boundAt = this.currentNow();
      this.db.prepare(
        "INSERT INTO sf_companion_core_memory_binding(singleton, owner_id, bound_at) VALUES (1,?,?)",
      ).run(this.ownerId, boundAt);
      const stored = this.db.prepare(
        "SELECT bound_at FROM sf_companion_core_memory_binding WHERE singleton=1",
      ).get();
      if (!stored) conflict("核心记忆主人绑定失败");
      return String(stored.bound_at);
    });
  }

  private currentNow(): string {
    return canonicalIso(this.now(), "now()");
  }

  private resolveNow(explicit: string | undefined): string {
    return explicit === undefined ? this.currentNow() : canonicalIso(explicit, "now");
  }

  private nextId(): string {
    return canonicalId(this.newId(), "generated core memory id");
  }

  private wrapWrite<T>(work: () => T): DomainResult<T> {
    try {
      return okResult(work());
    } catch (error) {
      if (error instanceof CompanionCoreMemoryError) {
        return errResult(error.code, error.message, error.detail);
      }
      const message = error instanceof Error ? error.message : "Companion core memory storage failed";
      if (/quota exceeded/i.test(message)) {
        return errResult("CORE_MEMORY_QUOTA_EXCEEDED", "核心记忆配额已满", { cause: message });
      }
      if (/UNIQUE constraint failed/i.test(message)) {
        return errResult("CORE_MEMORY_CONFLICT", "核心记忆写入发生冲突，请刷新后重试", { cause: message });
      }
      return errResult("CORE_MEMORY_STORAGE_FAILED", message);
    }
  }

  private rowById(id: string): Row | undefined {
    return this.db.prepare(
      "SELECT * FROM sf_companion_core_memory WHERE id=? AND owner_id=?",
    ).get(id, this.ownerId);
  }

  private mustRow(id: string): CompanionCoreMemoryEntry {
    const row = this.rowById(id);
    if (!row) throw new CompanionCoreMemoryError("CORE_MEMORY_CONFLICT", "核心记忆写入后无法读回", { id });
    return asEntry(row);
  }

  private assertExpectedVersion(row: Row, expected: number | undefined): void {
    if (expected === undefined) return;
    const actual = Number(row.version);
    if (actual !== expected) {
      conflict("核心记忆行版本已变化，请刷新后重试", { expectedVersion: expected, actualVersion: actual });
    }
  }

  private assertNotBefore(now: string, floor: string, field: string): void {
    if (now < floor) invalid(`${field} 不能早于条目的创建/生效时间`, { field, now, floor });
  }

  private activeUsage(): { readonly entries: number; readonly chars: number } {
    const row = this.db.prepare(
      "SELECT count(*) AS n, COALESCE(sum(length(text)), 0) AS chars "
      + "FROM sf_companion_core_memory WHERE owner_id=? AND status='active'",
    ).get(this.ownerId);
    return { entries: Number(row?.n ?? 0), chars: Number(row?.chars ?? 0) };
  }

  private pendingCount(): number {
    const row = this.db.prepare(
      "SELECT count(*) AS n FROM sf_companion_core_memory WHERE owner_id=? AND status='proposed'",
    ).get(this.ownerId);
    return Number(row?.n ?? 0);
  }

  private assertActiveQuota(text: string): void {
    const { entries, chars } = this.activeUsage();
    const incoming = codePointLength(text);
    if (entries >= LIMITS.maxActiveEntries) {
      quotaExceeded(`生效核心记忆最多 ${LIMITS.maxActiveEntries} 条`, {
        quota: "activeEntries", limit: LIMITS.maxActiveEntries, current: entries,
      });
    }
    if (chars + incoming > LIMITS.maxActiveTextChars) {
      quotaExceeded(`生效核心记忆总字数最多 ${LIMITS.maxActiveTextChars} 字符`, {
        quota: "activeChars", limit: LIMITS.maxActiveTextChars, current: chars, incoming,
      });
    }
  }

  private assertPendingQuota(): void {
    const current = this.pendingCount();
    if (current >= LIMITS.maxPendingProposals) {
      quotaExceeded(`待审核心记忆提案最多 ${LIMITS.maxPendingProposals} 条`, {
        quota: "pendingProposals", limit: LIMITS.maxPendingProposals, current,
      });
    }
  }

  private assertNoActiveDuplicate(text: string): void {
    const duplicate = this.db.prepare(
      "SELECT id FROM sf_companion_core_memory WHERE owner_id=? AND status='active' AND text=?",
    ).get(this.ownerId, text);
    if (duplicate) {
      conflict("已存在内容相同的生效核心记忆", { existingId: String(duplicate.id) });
    }
  }

  private retireActiveRow(row: Row, now: string): void {
    const result = this.db.prepare(
      "UPDATE sf_companion_core_memory SET status='retired', retired_at=?, updated_at=?, version=version+1 "
      + "WHERE id=? AND owner_id=? AND status='active' AND version=?",
    ).run(now, now, String(row.id), this.ownerId, Number(row.version));
    if (Number(result.changes) !== 1) {
      conflict("当前生效核心记忆在事务中发生变化，请重试", { id: String(row.id) });
    }
  }

  private insertRow(fields: {
    readonly id: string;
    readonly category: CompanionCoreMemoryCategory;
    readonly text: string;
    readonly sourceRefs: readonly string[];
    readonly authorKind: CompanionCoreMemoryAuthorKind;
    readonly proposedBy: string;
    readonly approvedBy: string | null;
    readonly status: "active" | "proposed";
    readonly supersedesId: string | null;
    readonly now: string;
  }): CompanionCoreMemoryEntry {
    const active = fields.status === "active";
    this.db.prepare(
      `INSERT INTO sf_companion_core_memory(
         id, owner_id, category, text, source_refs_json, author_kind, proposed_by, approved_by,
         status, version, supersedes_id, decision_note, created_at, updated_at, activated_at, retired_at
       ) VALUES (?,?,?,?,?,?,?,?,?,1,?,NULL,?,?,?,NULL)`,
    ).run(
      fields.id,
      this.ownerId,
      fields.category,
      fields.text,
      JSON.stringify(fields.sourceRefs),
      fields.authorKind,
      fields.proposedBy,
      fields.approvedBy,
      fields.status,
      fields.supersedesId,
      fields.now,
      fields.now,
      active ? fields.now : null,
    );
    return this.mustRow(fields.id);
  }

  // ── reads ──────────────────────────────────────────────────────────────────────────────────

  getBinding(): { readonly ownerId: string; readonly companionId: string; readonly boundAt: string } {
    return { ownerId: this.ownerId, companionId: this.companionId, boundAt: this.boundAt };
  }

  get(id: string): CompanionCoreMemoryEntry | null {
    const entryId = canonicalId(id, "id");
    const row = this.rowById(entryId);
    return row ? asEntry(row) : null;
  }

  listActive(options: CompanionCoreMemoryListOptions = {}): CompanionCoreMemoryEntry[] {
    if (!isPlainRecord(options)) invalid("listActive 选项必须为普通对象");
    exactKeys(options, ["category"], "listActive options");
    const category = options.category === undefined ? undefined : validateCategory(options.category);
    const rows = category === undefined
      ? this.db.prepare(
        `SELECT * FROM sf_companion_core_memory WHERE owner_id=? AND status='active' ORDER BY ${ACTIVE_ORDER}`,
      ).all(this.ownerId)
      : this.db.prepare(
        `SELECT * FROM sf_companion_core_memory WHERE owner_id=? AND status='active' AND category=? ORDER BY ${ACTIVE_ORDER}`,
      ).all(this.ownerId, category);
    return rows.map(asEntry);
  }

  listPending(): CompanionCoreMemoryEntry[] {
    return this.db.prepare(
      `SELECT * FROM sf_companion_core_memory WHERE owner_id=? AND status='proposed' ORDER BY ${PENDING_ORDER}`,
    ).all(this.ownerId).map(asEntry);
  }

  listHistory(options: CompanionCoreMemoryHistoryOptions = {}): CompanionCoreMemoryEntry[] {
    if (!isPlainRecord(options)) invalid("listHistory 选项必须为普通对象");
    exactKeys(options, ["category", "limit", "offset"], "listHistory options");
    const category = options.category === undefined ? undefined : validateCategory(options.category);
    const limit = options.limit === undefined ? 100 : integerAtLeast(options.limit, 1, "limit");
    const offset = options.offset === undefined ? 0 : integerAtLeast(options.offset, 0, "offset");
    if (limit > LIMITS.maxPageSize) invalid(`limit 不能超过 ${LIMITS.maxPageSize}`, { field: "limit" });
    const rows = category === undefined
      ? this.db.prepare(
        `SELECT * FROM sf_companion_core_memory WHERE owner_id=? ORDER BY ${HISTORY_ORDER} LIMIT ? OFFSET ?`,
      ).all(this.ownerId, limit, offset)
      : this.db.prepare(
        `SELECT * FROM sf_companion_core_memory WHERE owner_id=? AND category=? ORDER BY ${HISTORY_ORDER} LIMIT ? OFFSET ?`,
      ).all(this.ownerId, category, limit, offset);
    return rows.map(asEntry);
  }

  /**
   * Terminal history only (retired/rejected/withdrawn), newest first, with the total terminal
   * row count for pagination. Active and pending rows never appear here, so a history page is
   * stable regardless of how many live entries exist. Read-only; never changes state.
   */
  listTerminalPage(options: CompanionCoreMemoryHistoryOptions = {}): CompanionCoreMemoryTerminalPage {
    if (!isPlainRecord(options)) invalid("listTerminalPage 选项必须为普通对象");
    exactKeys(options, ["category", "limit", "offset"], "listTerminalPage options");
    const category = options.category === undefined ? undefined : validateCategory(options.category);
    const limit = options.limit === undefined ? 100 : integerAtLeast(options.limit, 1, "limit");
    const offset = options.offset === undefined ? 0 : integerAtLeast(options.offset, 0, "offset");
    if (limit > LIMITS.maxPageSize) invalid(`limit 不能超过 ${LIMITS.maxPageSize}`, { field: "limit" });
    const where = "owner_id=? AND status IN ('retired','rejected','withdrawn')"
      + (category === undefined ? "" : " AND category=?");
    const params: string[] = category === undefined ? [this.ownerId] : [this.ownerId, category];
    const totalRow = this.db.prepare(
      `SELECT count(*) AS n FROM sf_companion_core_memory WHERE ${where}`,
    ).get(...params);
    const rows = this.db.prepare(
      `SELECT * FROM sf_companion_core_memory WHERE ${where} ORDER BY ${HISTORY_ORDER} LIMIT ? OFFSET ?`,
    ).all(...params, limit, offset);
    return { entries: rows.map(asEntry), total: Number(totalRow?.n ?? 0) };
  }

  /** Active entries only, deterministic order (category, createdAt, id); no pending/retired. */
  effectiveForContext(): CompanionCoreMemoryContext {
    const rows = this.db.prepare(
      `SELECT * FROM sf_companion_core_memory WHERE owner_id=? AND status='active' ORDER BY ${ACTIVE_ORDER}`,
    ).all(this.ownerId);
    const items: CompanionCoreMemoryContextItem[] = [];
    let totalChars = 0;
    for (const row of rows) {
      const entry = asEntry(row);
      if (entry.approvedBy === null || entry.activatedAt === null) {
        throw new CompanionCoreMemoryError("CORE_MEMORY_CONFLICT", "active core memory row is missing approval metadata", {
          id: entry.id,
        });
      }
      items.push({
        id: entry.id,
        version: entry.version,
        category: entry.category,
        text: entry.text,
        sourceRefs: entry.sourceRefs,
        approvedBy: entry.approvedBy,
        activatedAt: entry.activatedAt,
      });
      totalChars += codePointLength(entry.text);
    }
    return { items, totalChars };
  }

  // ── owner-surface writes ────────────────────────────────────────────────────────────────────

  /**
   * Owner-created core entry: always active, authorKind=owner, proposedBy=approvedBy=bound
   * owner. With supersedesId, the target must be the current active row; it is retired and the
   * new active row is inserted atomically, preserving the old row. Without supersedesId an
   * exact active-text duplicate is rejected.
   */
  createOwnerEntry(input: CreateOwnerCoreMemoryInput): DomainResult<CompanionCoreMemoryEntry> {
    return this.wrapWrite(() => {
      if (!isPlainRecord(input)) invalid("createOwnerEntry 输入必须为普通对象");
      rejectForgedAuthority(input, "createOwnerEntry");
      exactKeys(input, ["text", "category", "sourceRefs", "supersedesId", "now"], "createOwnerEntry");
      const text = canonicalText(input.text, LIMITS.textMaxChars, "text");
      const category = validateCategory(input.category);
      const sourceRefs = validateSourceRefs(input.sourceRefs);
      const supersedesId = optionalId(input.supersedesId, "supersedesId");
      const explicitNow = input.now === undefined ? undefined : canonicalIso(input.now, "now");
      return inImmediateTx(this.db, () => {
        const now = this.resolveNow(explicitNow);
        if (supersedesId !== null) {
          const old = this.rowById(supersedesId);
          if (!old) notFound("supersedesId 指向的核心记忆不存在", { supersedesId });
          if (String(old.status) !== "active") {
            conflict("supersedesId 必须指向当前生效的核心记忆", {
              supersedesId, status: String(old.status),
            });
          }
          this.assertNotBefore(now, String(old.activated_at ?? old.created_at), "now");
          this.retireActiveRow(old, now);
        }
        this.assertActiveQuota(text);
        this.assertNoActiveDuplicate(text);
        return this.insertRow({
          id: this.nextId(),
          category,
          text,
          sourceRefs,
          authorKind: "owner",
          proposedBy: this.ownerId,
          approvedBy: this.ownerId,
          status: "active",
          supersedesId,
          now,
        });
      });
    });
  }

  // ── companion-surface writes ────────────────────────────────────────────────────────────────

  /**
   * Companion-proposed core entry: always status=proposed, authorKind=companion_model,
   * proposedBy=bound companionId, approvedBy null. Never changes the active set and never
   * accepts caller-supplied authority fields.
   */
  proposeFromCompanion(input: ProposeCompanionCoreMemoryInput): DomainResult<CompanionCoreMemoryEntry> {
    return this.wrapWrite(() => {
      if (!isPlainRecord(input)) invalid("proposeFromCompanion 输入必须为普通对象");
      rejectForgedAuthority(input, "proposeFromCompanion");
      exactKeys(input, ["text", "category", "sourceRefs", "now"], "proposeFromCompanion");
      const text = canonicalText(input.text, LIMITS.textMaxChars, "text");
      const category = validateCategory(input.category);
      const sourceRefs = validateSourceRefs(input.sourceRefs);
      const explicitNow = input.now === undefined ? undefined : canonicalIso(input.now, "now");
      return inImmediateTx(this.db, () => {
        const now = this.resolveNow(explicitNow);
        this.assertPendingQuota();
        const duplicate = this.db.prepare(
          "SELECT id, status FROM sf_companion_core_memory "
          + "WHERE owner_id=? AND status IN ('active','proposed') AND text=?",
        ).get(this.ownerId, text);
        if (duplicate) {
          conflict("相同内容的核心记忆已生效或已在待审中", {
            existingId: String(duplicate.id), existingStatus: String(duplicate.status),
          });
        }
        return this.insertRow({
          id: this.nextId(),
          category,
          text,
          sourceRefs,
          authorKind: "companion_model",
          proposedBy: this.companionId,
          approvedBy: null,
          status: "proposed",
          supersedesId: null,
          now,
        });
      });
    });
  }

  /** Withdraw only a pending proposal authored by this bound Companion; terminal rows never move. */
  withdrawProposal(
    proposalId: string,
    options: WithdrawCoreMemoryProposalOptions = {},
  ): DomainResult<CompanionCoreMemoryEntry> {
    return this.wrapWrite(() => {
      const id = canonicalId(proposalId, "proposalId");
      const raw = optionalPlainRecord(options, "withdrawProposal");
      rejectForgedAuthority(raw, "withdrawProposal");
      exactKeys(raw, ["expectedVersion", "now"], "withdrawProposal options");
      const expectedVersion = optionalVersion(raw.expectedVersion);
      const explicitNow = raw.now === undefined ? undefined : canonicalIso(raw.now, "now");
      return inImmediateTx(this.db, () => {
        const row = this.rowById(id);
        if (!row) notFound("待撤回的核心记忆提案不存在", { proposalId: id });
        if (String(row.status) !== "proposed" || String(row.author_kind) !== "companion_model"
          || String(row.proposed_by) !== this.companionId) {
          conflict("只能撤回她本人尚未审阅的提案", { proposalId: id, status: String(row.status) });
        }
        this.assertExpectedVersion(row, expectedVersion);
        const now = this.resolveNow(explicitNow);
        this.assertNotBefore(now, String(row.created_at), "now");
        const result = this.db.prepare(
          "UPDATE sf_companion_core_memory SET status='withdrawn', updated_at=?, version=version+1 "
          + "WHERE id=? AND owner_id=? AND status='proposed' AND version=?",
        ).run(now, id, this.ownerId, Number(row.version));
        if (Number(result.changes) !== 1) conflict("撤回事务未命中预期版本，请重试", { proposalId: id });
        return this.mustRow(id);
      });
    });
  }

  // ── owner review / lifecycle writes ─────────────────────────────────────────────────────────

  /**
   * Owner approval of a proposed entry. Atomically (optionally) retires the current active
   * superseded row and activates the proposal with approvedBy=bound owner. State/CAS ensures a
   * single winner; quota and duplicate-active checks run before the update and roll back the
   * retirement if they fail.
   */
  approveProposal(
    proposalId: string,
    options: ApproveCoreMemoryProposalOptions = {},
  ): DomainResult<CompanionCoreMemoryEntry> {
    return this.wrapWrite(() => {
      const id = canonicalId(proposalId, "proposalId");
      const raw = optionalPlainRecord(options, "approveProposal");
      rejectForgedAuthority(raw, "approveProposal");
      exactKeys(raw, ["expectedVersion", "supersedesId", "now"], "approveProposal options");
      const expectedVersion = optionalVersion(raw.expectedVersion);
      const supersedesId = optionalId(raw.supersedesId, "supersedesId");
      const explicitNow = raw.now === undefined ? undefined : canonicalIso(raw.now, "now");
      if (supersedesId === id) invalid("supersedesId 不能指向提案自身", { field: "supersedesId" });
      return inImmediateTx(this.db, () => {
        const row = this.rowById(id);
        if (!row) notFound("待审核心记忆提案不存在", { proposalId: id });
        if (String(row.status) !== "proposed") {
          conflict("只有 proposed 提案可以批准", { proposalId: id, status: String(row.status) });
        }
        this.assertExpectedVersion(row, expectedVersion);
        const now = this.resolveNow(explicitNow);
        this.assertNotBefore(now, String(row.created_at), "now");
        if (supersedesId !== null) {
          const old = this.rowById(supersedesId);
          if (!old) notFound("supersedesId 指向的核心记忆不存在", { supersedesId });
          if (String(old.status) !== "active") {
            conflict("supersedesId 必须指向当前生效的核心记忆", {
              supersedesId, status: String(old.status),
            });
          }
          this.assertNotBefore(now, String(old.activated_at ?? old.created_at), "now");
          this.retireActiveRow(old, now);
        }
        this.assertActiveQuota(String(row.text));
        this.assertNoActiveDuplicate(String(row.text));
        const result = this.db.prepare(
          "UPDATE sf_companion_core_memory "
          + "SET status='active', approved_by=?, activated_at=?, updated_at=?, supersedes_id=?, version=version+1 "
          + "WHERE id=? AND owner_id=? AND status='proposed' AND version=?",
        ).run(this.ownerId, now, now, supersedesId, id, this.ownerId, Number(row.version));
        if (Number(result.changes) !== 1) conflict("批准事务未命中预期版本，请重试", { proposalId: id });
        return this.mustRow(id);
      });
    });
  }

  /** Owner rejects any pending proposal. Optional reason is stored as decisionNote (<=500). */
  rejectProposal(
    proposalId: string,
    options: RejectCoreMemoryProposalOptions = {},
  ): DomainResult<CompanionCoreMemoryEntry> {
    return this.wrapWrite(() => {
      const id = canonicalId(proposalId, "proposalId");
      const raw = optionalPlainRecord(options, "rejectProposal");
      rejectForgedAuthority(raw, "rejectProposal");
      exactKeys(raw, ["reason", "expectedVersion", "now"], "rejectProposal options");
      const reason = validateDecisionNote(raw.reason, "reason");
      const expectedVersion = optionalVersion(raw.expectedVersion);
      const explicitNow = raw.now === undefined ? undefined : canonicalIso(raw.now, "now");
      return inImmediateTx(this.db, () => {
        const row = this.rowById(id);
        if (!row) notFound("待审核心记忆提案不存在", { proposalId: id });
        if (String(row.status) !== "proposed") {
          conflict("只有 proposed 提案可以驳回", { proposalId: id, status: String(row.status) });
        }
        this.assertExpectedVersion(row, expectedVersion);
        const now = this.resolveNow(explicitNow);
        this.assertNotBefore(now, String(row.created_at), "now");
        const result = this.db.prepare(
          "UPDATE sf_companion_core_memory "
          + "SET status='rejected', decision_note=?, updated_at=?, version=version+1 "
          + "WHERE id=? AND owner_id=? AND status='proposed' AND version=?",
        ).run(reason, now, id, this.ownerId, Number(row.version));
        if (Number(result.changes) !== 1) conflict("驳回事务未命中预期版本，请重试", { proposalId: id });
        return this.mustRow(id);
      });
    });
  }

  /** Owner retires a currently active entry (mistake correction); the row remains as history. */
  retireOwnerEntry(
    memoryId: string,
    options: RetireCoreMemoryEntryOptions = {},
  ): DomainResult<CompanionCoreMemoryEntry> {
    return this.wrapWrite(() => {
      const id = canonicalId(memoryId, "memoryId");
      const raw = optionalPlainRecord(options, "retireOwnerEntry");
      rejectForgedAuthority(raw, "retireOwnerEntry");
      exactKeys(raw, ["reason", "expectedVersion", "now"], "retireOwnerEntry options");
      const reason = validateDecisionNote(raw.reason, "reason");
      const expectedVersion = optionalVersion(raw.expectedVersion);
      const explicitNow = raw.now === undefined ? undefined : canonicalIso(raw.now, "now");
      return inImmediateTx(this.db, () => {
        const row = this.rowById(id);
        if (!row) notFound("核心记忆不存在", { memoryId: id });
        if (String(row.status) !== "active") {
          conflict("只有 active 的核心记忆可以退役", { memoryId: id, status: String(row.status) });
        }
        this.assertExpectedVersion(row, expectedVersion);
        const now = this.resolveNow(explicitNow);
        this.assertNotBefore(now, String(row.activated_at ?? row.created_at), "now");
        const result = this.db.prepare(
          "UPDATE sf_companion_core_memory "
          + "SET status='retired', retired_at=?, decision_note=?, updated_at=?, version=version+1 "
          + "WHERE id=? AND owner_id=? AND status='active' AND version=?",
        ).run(now, reason, now, id, this.ownerId, Number(row.version));
        if (Number(result.changes) !== 1) conflict("退役事务未命中预期版本，请重试", { memoryId: id });
        return this.mustRow(id);
      });
    });
  }
}
