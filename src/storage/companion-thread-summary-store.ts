/**
 * Companion thread summary store (control database, migration 0029 / v44).
 *
 * TRUSTED HOST-SYSTEM WRITER ONLY. This module records a summary that the host already produced
 * through its own trusted generation pipeline; it is NOT a model tool, exposes no generation,
 * candidate selection, automatic summarisation, forgetting or prompt-writing capability. The
 * stored text is untrusted generated data and is only ever mapped into the dynamic workContext
 * section by Context V2. A model must never be able to call `recordGenerated` directly.
 *
 * The store is bound to one host-authenticated owner (persisted on first open; a later mismatch
 * throws). It never writes sf_companion_records / FTS, core memory, self revisions, attempts or
 * threads. Expected validation, authorization, not-found and storage failures on writes return
 * the DomainResult envelope and never throw.
 *
 * Coverage semantics: `sourceMessageIds` is canonicalised to unique ids ordered by ascending
 * message seq. Gaps are allowed (the array is the explicit set of sources the summary used).
 * `coveredStartSeq`/`coveredEndSeq` must equal the min/max source seq, and `coveredEndSeq` must
 * equal the thread's latest seq when recorded — a freshly recorded summary is immediately valid.
 *
 * Forget tombstones (migration 0036): a summary whose explicit source list contains a message
 * with a durable `sf_companion_forgotten_messages` row that is NEWER than the summary's own
 * activation time is never usable as active context (`getActive` reports `source_forgotten`
 * instead of returning it). A full rebuild of a short thread may still record a new summary
 * that names a tombstoned message as a source: the service masks that message's text in the
 * generator input and re-checks tombstones after the model await, so a summary activated at or
 * after the tombstone time cannot quote the forgotten prose. Rolling from an old summary whose
 * sources include a tombstone is refused by the service (SUMMARY_SOURCE_FORGOTTEN) rather than
 * sending or writing that old text.
 */
import {
  COMPANION_THREAD_SUMMARY_GENERATION_KIND,
  COMPANION_THREAD_SUMMARY_LIMITS as LIMITS,
  CompanionThreadSummaryError,
  type CompanionThreadSummary,
  type CompanionThreadSummaryActive,
  type CompanionThreadSummaryStaleReason,
  type CompanionThreadSummaryStatus,
} from "../domain/companion-thread-summary.ts";
import { errResult, okResult, type DomainResult } from "../domain/types.ts";
import { generateUlid, nowIso } from "../domain/ids.ts";
import { ensureMigrations } from "./migrator.ts";
import { inImmediateTx, type SqlDatabase } from "./sqlite-engine.ts";
import { registerStoreDatabase } from "./store-database.ts";
import { strOrNull } from "./store-helpers.ts";

type Row = Record<string, unknown>;

export interface CompanionThreadSummaryStoreOptions {
  /** Host-authenticated human owner id; persisted once and required to match on later opens. */
  readonly ownerId: string;
  /** ISO UTC timestamp source; injectable for deterministic tests. Must return canonical UTC. */
  readonly now?: () => string;
  /** Summary id factory; defaults to `cts_<ULID>`. */
  readonly newId?: () => string;
}

/** Input accepted only from the trusted host system entrypoint, never from a model tool. */
export interface RecordGeneratedThreadSummaryInput {
  readonly threadId: string;
  readonly text: string;
  readonly sourceMessageIds: readonly string[];
  readonly coveredStartSeq: number;
  readonly coveredEndSeq: number;
  readonly modelRunId?: string | null;
  readonly now?: string;
}

export interface InvalidateThreadSummaryResult {
  readonly invalidated: boolean;
  readonly summary: CompanionThreadSummary | null;
}

export interface CompanionThreadSummaryHistoryOptions {
  readonly limit?: number;
  readonly offset?: number;
}

/**
 * Bounded read-only scheduling view for automatic-summary candidate selection. It carries only
 * counts/versions/coverage boundaries, never message bodies or summary prose.
 */
export interface CompanionThreadSummaryThreadState {
  readonly threadId: string;
  /** Highest persisted message seq for the thread; 0 when the thread has no messages. */
  readonly latestSeq: number;
  /** Version of the usable active summary (fresh, explicit sources still current), or null. */
  readonly activeVersion: number | null;
  /** coveredEndSeq of that usable active summary, or null when none is usable. */
  readonly activeCoveredEndSeq: number | null;
  /**
   * Coverage boundary to count newly arrived messages from: the raw active row's coveredEndSeq
   * (even when logically stale because the thread advanced) when an active row exists, otherwise
   * null. Terminal rows are never a rollup base.
   */
  readonly previousCoveredEndSeq: number | null;
}

interface MessagePointer {
  readonly seq: number;
  readonly id: string;
}

interface ValidatedRecordInput {
  readonly threadId: string;
  readonly text: string;
  readonly sourceMessageIds: readonly string[];
  readonly coveredStartSeq: number;
  readonly coveredEndSeq: number;
  readonly modelRunId: string | null;
  readonly now: string;
}

type Freshness =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: CompanionThreadSummaryStaleReason };

const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
/** No raw controls except TAB/LF/CR; no bidi, zero-width/BOM, line/paragraph separators. */
const UNSAFE_SUMMARY_TEXT = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u061C\u200B-\u200F\u2028\u2029\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/u;
/** Single-line identifiers/reasons: no whitespace, no controls/bidi/zero-width. */
const UNSAFE_ID = /[\u0000-\u0020\u007F-\u009F\u061C\u200B-\u200F\u2028\u2029\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/u;
/** Single-line prose reason: spaces allowed, other controls/bidi/zero-width rejected. */
const UNSAFE_LINE = /[\u0000-\u001F\u007F-\u009F\u061C\u200B-\u200F\u2028\u2029\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/u;
const DEFAULT_STALE_REASON = "invalidated_by_host";
const RECORD_INPUT_KEYS = new Set([
  "threadId", "text", "sourceMessageIds", "coveredStartSeq", "coveredEndSeq", "modelRunId", "now",
]);
const FORGED_AUTHORITY_KEYS = new Set([
  "id", "ownerId", "owner_id", "status", "version", "generationKind", "generation_kind",
  "createdAt", "created_at", "activatedAt", "activated_at", "retiredAt", "retired_at",
  "staleReason", "stale_reason", "actor", "role", "author", "trustedSource", "trusted_source",
]);

function invalid(message: string, detail?: Readonly<Record<string, unknown>>): never {
  throw new CompanionThreadSummaryError("THREAD_SUMMARY_INVALID", message, detail);
}

function forbidden(message: string, detail?: Readonly<Record<string, unknown>>): never {
  throw new CompanionThreadSummaryError("THREAD_SUMMARY_FORBIDDEN", message, detail);
}

function notFound(message: string, detail?: Readonly<Record<string, unknown>>): never {
  throw new CompanionThreadSummaryError("THREAD_SUMMARY_NOT_FOUND", message, detail);
}

function conflict(message: string, detail?: Readonly<Record<string, unknown>>): never {
  throw new CompanionThreadSummaryError("THREAD_SUMMARY_CONFLICT", message, detail);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function codePointLength(value: string): number {
  let count = 0;
  for (const _ of value) count += 1;
  return count;
}

function canonicalId(value: unknown, field: string, max: number = LIMITS.idMaxChars): string {
  if (typeof value !== "string") invalid(`${field} 必须为字符串`, { field });
  if (!value.isWellFormed() || UNSAFE_ID.test(value)) {
    invalid(`${field} 不能包含空白、控制字符或方向覆盖字符`, { field });
  }
  if (value.length === 0 || value.length > max) invalid(`${field} 长度必须为 1..${max}`, { field });
  if (value !== value.trim()) invalid(`${field} 不能包含首尾空白`, { field });
  return value;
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

/** Untrusted multi-line summary prose: trimmed, <=4000 code points, no unsafe raw controls. */
function canonicalSummaryText(value: unknown): string {
  if (typeof value !== "string") invalid("text 必须为字符串", { field: "text" });
  if (!value.isWellFormed()) invalid("text 包含非法 UTF-16", { field: "text" });
  if (UNSAFE_SUMMARY_TEXT.test(value)) {
    invalid("text 包含控制字符、零宽字符、方向覆盖字符或行分隔符", { field: "text" });
  }
  const text = value.trim();
  if (text.length === 0) invalid("text 不能为空", { field: "text" });
  if (codePointLength(text) > LIMITS.textMaxChars) {
    invalid(`text 长度不能超过 ${LIMITS.textMaxChars} 字符`, { field: "text", max: LIMITS.textMaxChars });
  }
  return text;
}

function canonicalReason(value: unknown): string {
  if (typeof value !== "string") invalid("reason 必须为字符串", { field: "reason" });
  if (!value.isWellFormed()) invalid("reason 包含非法 UTF-16", { field: "reason" });
  if (UNSAFE_LINE.test(value)) invalid("reason 不能包含控制字符或方向覆盖字符", { field: "reason" });
  const reason = value.trim();
  if (reason.length === 0 || codePointLength(reason) > LIMITS.maxStaleReasonChars) {
    invalid(`reason 长度必须为 1..${LIMITS.maxStaleReasonChars}`, { field: "reason" });
  }
  return reason;
}

function validateRecordInput(raw: unknown, clockNow: () => string): ValidatedRecordInput {
  if (!isPlainRecord(raw)) invalid("recordGenerated 输入必须为普通对象");
  for (const key of Object.keys(raw)) {
    if (!RECORD_INPUT_KEYS.has(key)) {
      if (FORGED_AUTHORITY_KEYS.has(key)) {
        forbidden(`recordGenerated 不接受调用方指定 ${key}；版本、状态、归属与时间线只能由存储写入`, {
          field: key, key,
        });
      }
      invalid(`recordGenerated 含未知字段：${key}`, { field: key, key });
    }
  }
  const threadId = canonicalId(raw.threadId, "threadId");
  const text = canonicalSummaryText(raw.text);
  if (!Array.isArray(raw.sourceMessageIds)) invalid("sourceMessageIds 必须为字符串数组", { field: "sourceMessageIds" });
  if (raw.sourceMessageIds.length === 0) invalid("sourceMessageIds 不能为空", { field: "sourceMessageIds" });
  if (raw.sourceMessageIds.length > LIMITS.maxSourceMessages) {
    invalid(`sourceMessageIds 最多 ${LIMITS.maxSourceMessages} 项`, { field: "sourceMessageIds" });
  }
  const unique = new Set<string>();
  for (let i = 0; i < raw.sourceMessageIds.length; i += 1) {
    unique.add(canonicalId(raw.sourceMessageIds[i], `sourceMessageIds[${i}]`, LIMITS.maxMessageIdChars));
  }
  const start = raw.coveredStartSeq;
  const end = raw.coveredEndSeq;
  if (typeof start !== "number" || !Number.isSafeInteger(start) || start < 1) {
    invalid("coveredStartSeq 必须为不小于 1 的整数", { field: "coveredStartSeq" });
  }
  if (typeof end !== "number" || !Number.isSafeInteger(end) || end < 1) {
    invalid("coveredEndSeq 必须为不小于 1 的整数", { field: "coveredEndSeq" });
  }
  if (start > end) invalid("coveredStartSeq 不能大于 coveredEndSeq", { field: "coveredStartSeq" });
  let modelRunId: string | null = null;
  if (raw.modelRunId !== undefined && raw.modelRunId !== null) {
    modelRunId = canonicalId(raw.modelRunId, "modelRunId", LIMITS.maxModelRunIdChars);
  }
  const now = canonicalIso(raw.now === undefined ? clockNow() : raw.now, "now");
  return {
    threadId, text, sourceMessageIds: [...unique], coveredStartSeq: start, coveredEndSeq: end, modelRunId, now,
  };
}

function parseSourceIds(raw: unknown): string[] {
  try {
    const parsed: unknown = JSON.parse(String(raw));
    if (!Array.isArray(parsed) || parsed.some((entry) => typeof entry !== "string")) {
      throw new Error("not a string array");
    }
    return parsed as string[];
  } catch {
    throw new CompanionThreadSummaryError("THREAD_SUMMARY_CONFLICT", "thread summary sourceMessageIds 数据损坏");
  }
}

function asSummary(row: Row): CompanionThreadSummary {
  return {
    id: String(row.id),
    ownerId: String(row.owner_id),
    threadId: String(row.thread_id),
    version: Number(row.version),
    coveredStartSeq: Number(row.covered_start_seq),
    coveredEndSeq: Number(row.covered_end_seq),
    sourceMessageIds: parseSourceIds(row.source_message_ids_json),
    text: String(row.text),
    status: String(row.status) as CompanionThreadSummaryStatus,
    generationKind: COMPANION_THREAD_SUMMARY_GENERATION_KIND,
    modelRunId: strOrNull(row.model_run_id),
    createdAt: String(row.created_at),
    activatedAt: String(row.activated_at),
    retiredAt: strOrNull(row.retired_at),
    staleReason: strOrNull(row.stale_reason),
  };
}

/**
 * Is the recorded coverage still exactly current for these messages?
 * Every listed source must still exist in the thread, in ascending seq order, spanning the stored
 * range, and the thread's latest seq must still equal coveredEndSeq (no newer message, none of the
 * end messages deleted). Gaps between listed sources are intentional and remain valid.
 */
function assessFreshness(
  summary: CompanionThreadSummary,
  threadExists: boolean,
  messages: readonly MessagePointer[],
  forgottenAt: ReadonlyMap<string, string> = new Map(),
): Freshness {
  if (!threadExists) return { ok: false, reason: "thread_missing" };
  if (messages.length === 0) return { ok: false, reason: "empty_thread" };
  // A tombstone newer than this summary takes precedence over ordinary freshness reasons: the
  // stored prose may quote content the owner has since forgotten.
  const activatedMs = Date.parse(summary.activatedAt);
  for (const id of summary.sourceMessageIds) {
    const tombstonedAt = forgottenAt.get(id);
    // A summary activated at/before the tombstone may quote forgotten prose. A later summary
    // rebuilt from the masked projection is allowed (its source list keeps the id for coverage).
    if (tombstonedAt !== undefined && Date.parse(tombstonedAt) >= activatedMs) {
      return { ok: false, reason: "source_forgotten" };
    }
  }
  const latest = messages[messages.length - 1]!.seq;
  if (latest > summary.coveredEndSeq) return { ok: false, reason: "thread_advanced" };
  if (latest < summary.coveredEndSeq) return { ok: false, reason: "source_missing" };
  const seqById = new Map(messages.map((m) => [m.id, m.seq] as const));
  let previous = -1;
  let first = -1;
  let last = -1;
  for (const id of summary.sourceMessageIds) {
    const seq = seqById.get(id);
    if (seq === undefined) return { ok: false, reason: "source_missing" };
    if (seq <= previous) return { ok: false, reason: "corrupt" };
    if (first === -1) first = seq;
    previous = seq;
    last = seq;
  }
  if (first !== summary.coveredStartSeq || last !== summary.coveredEndSeq) {
    return { ok: false, reason: "range_mismatch" };
  }
  return { ok: true };
}

export class CompanionThreadSummaryStore {
  private readonly db: SqlDatabase;
  private readonly ownerId: string;
  private readonly now: () => string;
  private readonly newId: () => string;
  private readonly boundAt: string;

  constructor(db: SqlDatabase, options: CompanionThreadSummaryStoreOptions) {
    if (!isPlainRecord(options)) invalid("CompanionThreadSummaryStore options 缺失或不是普通对象");
    if (options.now !== undefined && typeof options.now !== "function") invalid("now 必须为函数");
    if (options.newId !== undefined && typeof options.newId !== "function") invalid("newId 必须为函数");
    this.db = db;
    this.ownerId = canonicalId(options.ownerId, "ownerId");
    this.now = options.now ?? (() => nowIso());
    this.newId = options.newId ?? (() => `cts_${generateUlid()}`);
    this.boundAt = this.initialize();
    registerStoreDatabase(this, db);
  }

  /** Persist/verify the single owner binding; existing rows are never rewritten. */
  private initialize(): string {
    ensureMigrations(this.db, "control");
    return inImmediateTx(this.db, () => {
      const identity = this.db.prepare(
        "SELECT owner_id FROM sf_companion_identity WHERE singleton=1",
      ).get();
      if (identity && String(identity.owner_id) !== this.ownerId) {
        conflict("线程摘要的 ownerId 与已绑定的 Companion 主人身份不一致", {
          boundOwnerId: String(identity.owner_id),
          suppliedOwnerId: this.ownerId,
        });
      }
      const existing = this.db.prepare(
        "SELECT owner_id, bound_at FROM sf_companion_thread_summary_binding WHERE singleton=1",
      ).get();
      if (existing) {
        if (String(existing.owner_id) !== this.ownerId) {
          conflict("线程摘要已绑定到其他主人，不能以该 ownerId 打开", {
            boundOwnerId: String(existing.owner_id),
            suppliedOwnerId: this.ownerId,
          });
        }
        return String(existing.bound_at);
      }
      const boundAt = canonicalIso(this.now(), "now");
      this.db.prepare(
        "INSERT INTO sf_companion_thread_summary_binding(singleton, owner_id, bound_at) VALUES (1, ?, ?)",
      ).run(this.ownerId, boundAt);
      const seeded = this.db.prepare(
        "SELECT bound_at FROM sf_companion_thread_summary_binding WHERE singleton=1",
      ).get();
      if (!seeded) throw new CompanionThreadSummaryError("THREAD_SUMMARY_STORAGE_FAILED", "线程摘要绑定写入失败");
      return String(seeded.bound_at);
    });
  }

  getBinding(): { readonly ownerId: string; readonly boundAt: string } {
    return { ownerId: this.ownerId, boundAt: this.boundAt };
  }

  private messagesOf(threadId: string): MessagePointer[] {
    return this.db.prepare(
      "SELECT seq, id FROM sf_companion_messages WHERE thread_id=? ORDER BY seq ASC",
    ).all(threadId).map((row) => ({ seq: Number(row.seq), id: String(row.id) }));
  }

  /** Tombstoned message ids in this thread mapped to their forget time (ids/timestamps only). */
  private forgottenAtOf(threadId: string): Map<string, string> {
    return new Map(this.db.prepare(`
      SELECT f.message_id AS message_id, f.forgotten_at AS forgotten_at FROM sf_companion_forgotten_messages f
      JOIN sf_companion_messages m ON m.id=f.message_id WHERE m.thread_id=?
    `).all(threadId).map((row) => [String(row.message_id), String(row.forgotten_at)] as const));
  }

  private threadExists(threadId: string): boolean {
    return !!this.db.prepare("SELECT 1 AS ok FROM sf_companion_threads WHERE id=?").get(threadId);
  }

  private wrapWrite<T>(work: () => T): DomainResult<T> {
    try {
      return okResult(work());
    } catch (error) {
      if (error instanceof CompanionThreadSummaryError) {
        return errResult(error.code, error.message, error.detail);
      }
      const message = error instanceof Error ? error.message : "Companion thread summary storage failed";
      if (/UNIQUE constraint failed/i.test(message)) {
        return errResult("THREAD_SUMMARY_CONFLICT", "线程摘要写入发生冲突，请刷新后重试", { cause: message });
      }
      return errResult("THREAD_SUMMARY_STORAGE_FAILED", "线程摘要存储失败，未写入。", { cause: message });
    }
  }

  /**
   * TRUSTED HOST-SYSTEM ENTRYPOINT ONLY. Record one already-generated summary as the new active
   * version for its thread. The previous active row is retired, or marked stale when its coverage
   * is no longer current. Rejects foreign/missing source ids, empty threads, future/outdated end
   * seq, empty/over-long/unsafe text, and forged authority fields. No generation is performed.
   */
  recordGenerated(input: RecordGeneratedThreadSummaryInput): DomainResult<CompanionThreadSummary> {
    let validated: ValidatedRecordInput;
    try {
      validated = validateRecordInput(input, this.now);
    } catch (error) {
      if (error instanceof CompanionThreadSummaryError) {
        return errResult(error.code, error.message, error.detail);
      }
      return errResult("THREAD_SUMMARY_INVALID", "线程摘要输入无效。");
    }
    return this.wrapWrite(() => inImmediateTx(this.db, () => {
      const exists = this.threadExists(validated.threadId);
      if (!exists) notFound("对话不存在，不能记录摘要。", { field: "threadId" });
      const messages = this.messagesOf(validated.threadId);
      if (messages.length === 0) invalid("空对话不能记录摘要。", { field: "threadId" });
      const seqById = new Map(messages.map((m) => [m.id, m.seq] as const));
      const pointers: MessagePointer[] = [];
      for (const id of validated.sourceMessageIds) {
        const seq = seqById.get(id);
        if (seq === undefined) {
          invalid("sourceMessageIds 中的消息不属于该对话或不存在。", { field: "sourceMessageIds" });
        }
        pointers.push({ seq, id });
      }
      pointers.sort((a, b) => a.seq - b.seq);
      const first = pointers[0]!;
      const last = pointers[pointers.length - 1]!;
      if (first.seq !== validated.coveredStartSeq) {
        invalid("coveredStartSeq 必须等于来源消息的最小 seq。", {
          field: "coveredStartSeq", expected: first.seq,
        });
      }
      if (last.seq !== validated.coveredEndSeq) {
        invalid("coveredEndSeq 必须等于来源消息的最大 seq。", {
          field: "coveredEndSeq", expected: last.seq,
        });
      }
      const latest = messages[messages.length - 1]!;
      if (validated.coveredEndSeq !== latest.seq) {
        invalid("coveredEndSeq 必须等于该对话当前最新消息的 seq；不能超过最新消息，也不能遗漏最新消息。", {
          field: "coveredEndSeq", supplied: validated.coveredEndSeq, latestSeq: latest.seq,
        });
      }

      const previous = this.db.prepare(
        "SELECT * FROM sf_companion_thread_summaries WHERE thread_id=? AND status='active'",
      ).get(validated.threadId);
      const maxVersion = Number(this.db.prepare(
        "SELECT COALESCE(MAX(version), 0) AS v FROM sf_companion_thread_summaries WHERE thread_id=?",
      ).get(validated.threadId)?.v ?? 0);
      if (previous) {
        const old = asSummary(previous);
        const nowMs = Date.parse(validated.now);
        if (nowMs < Date.parse(old.activatedAt)) {
          invalid("now 不能早于上一条摘要的激活时间。", { field: "now" });
        }
        const fresh = assessFreshness(old, exists, messages, this.forgottenAtOf(validated.threadId));
        const nextStatus: CompanionThreadSummaryStatus = fresh.ok ? "retired" : "stale";
        const reason = fresh.ok ? null : fresh.reason;
        const updated = this.db.prepare(
          "UPDATE sf_companion_thread_summaries SET status=?, retired_at=?, stale_reason=? WHERE id=? AND status='active'",
        ).run(nextStatus, validated.now, reason, old.id);
        if (Number(updated.changes) !== 1) conflict("上一条有效摘要已被并发更新，请重试。");
      }

      const id = canonicalId(this.newId(), "generated thread summary id");
      this.db.prepare(`
        INSERT INTO sf_companion_thread_summaries(
          id, owner_id, thread_id, version, covered_start_seq, covered_end_seq,
          source_message_ids_json, text, status, generation_kind, model_run_id,
          created_at, activated_at, retired_at, stale_reason
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,NULL)
      `).run(
        id, this.ownerId, validated.threadId, maxVersion + 1,
        validated.coveredStartSeq, validated.coveredEndSeq,
        JSON.stringify(pointers.map((m) => m.id)), validated.text,
        "active", COMPANION_THREAD_SUMMARY_GENERATION_KIND, validated.modelRunId,
        validated.now, validated.now,
      );
      const row = this.db.prepare("SELECT * FROM sf_companion_thread_summaries WHERE id=?").get(id);
      if (!row) throw new CompanionThreadSummaryError("THREAD_SUMMARY_STORAGE_FAILED", "线程摘要写入后无法读取");
      return asSummary(row);
    }));
  }

  /**
   * Pure read: the usable active summary for `threadId`, or `{summary:null, staleReason}` when
   * the active row's coverage is no longer current (newer message, deleted source, missing
   * thread). Never mutates; `invalidate` is the explicit writer that finalises a stale row.
   * Storage failures throw (the context adapter converts them to a typed fail-closed error).
   */
  getActive(threadId: string): CompanionThreadSummaryActive {
    const id = canonicalId(threadId, "threadId");
    const row = this.db.prepare(
      "SELECT * FROM sf_companion_thread_summaries WHERE thread_id=? AND status='active'",
    ).get(id);
    if (!row) return { summary: null, staleReason: null };
    const summary = asSummary(row);
    const exists = this.threadExists(id);
    const messages = exists ? this.messagesOf(id) : [];
    const fresh = assessFreshness(summary, exists, messages, exists ? this.forgottenAtOf(id) : new Map());
    return fresh.ok ? { summary, staleReason: null } : { summary: null, staleReason: fresh.reason };
  }

  /**
   * Pure read used by the host-side auto-summary scheduler only. Returns the latest message seq
   * and active coverage boundaries without exposing message text or summary text. It never
   * mutates rows, never records a summary and never calls a model.
   */
  readThreadState(threadId: string): CompanionThreadSummaryThreadState {
    const id = canonicalId(threadId, "threadId");
    const latestRow = this.db.prepare(
      "SELECT COALESCE(MAX(seq), 0) AS latest FROM sf_companion_messages WHERE thread_id=?",
    ).get(id);
    const latestSeq = Number(latestRow?.latest ?? 0);
    const active = this.getActive(id);
    const activeVersion = active.summary ? active.summary.version : null;
    const activeCoveredEndSeq = active.summary ? active.summary.coveredEndSeq : null;
    let previousCoveredEndSeq: number | null = activeCoveredEndSeq;
    if (previousCoveredEndSeq === null) {
      const raw = this.db.prepare(
        "SELECT covered_end_seq FROM sf_companion_thread_summaries WHERE thread_id=? AND status='active'",
      ).get(id);
      if (raw) previousCoveredEndSeq = Number(raw.covered_end_seq);
    }
    return { threadId: id, latestSeq, activeVersion, activeCoveredEndSeq, previousCoveredEndSeq };
  }

  /**
   * Explicitly mark the active summary stale (terminal). No active row / repeated invalidation is
   * an idempotent no-op. `reason` is a bounded single-line string; defaults to a host token.
   */
  invalidate(threadId: string, reason?: string | null, now?: string): DomainResult<InvalidateThreadSummaryResult> {
    return this.wrapWrite(() => inImmediateTx(this.db, () => {
      const id = canonicalId(threadId, "threadId");
      const staleReason = canonicalReason(reason === undefined || reason === null ? DEFAULT_STALE_REASON : reason);
      const at = canonicalIso(now === undefined ? this.now() : now, "now");
      const row = this.db.prepare(
        "SELECT * FROM sf_companion_thread_summaries WHERE thread_id=? AND status='active'",
      ).get(id);
      if (!row) return { invalidated: false, summary: null };
      const old = asSummary(row);
      if (Date.parse(at) < Date.parse(old.activatedAt)) {
        invalid("now 不能早于摘要的激活时间。", { field: "now" });
      }
      const updated = this.db.prepare(
        "UPDATE sf_companion_thread_summaries SET status='stale', retired_at=?, stale_reason=? WHERE id=? AND status='active'",
      ).run(at, staleReason, old.id);
      if (Number(updated.changes) !== 1) conflict("摘要已被并发更新，请重试。");
      const after = this.db.prepare("SELECT * FROM sf_companion_thread_summaries WHERE id=?").get(old.id);
      return { invalidated: true, summary: after ? asSummary(after) : null };
    }));
  }

  /** All summary versions for a thread (newest version first), including terminal rows. */
  listHistory(threadId: string, options: CompanionThreadSummaryHistoryOptions = {}): CompanionThreadSummary[] {
    const id = canonicalId(threadId, "threadId");
    const { limit = 100, offset = 0 } = options;
    if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(offset) || offset < 0) {
      invalid("分页参数不正确。", { field: "options" });
    }
    return this.db.prepare(
      "SELECT * FROM sf_companion_thread_summaries WHERE thread_id=? ORDER BY version DESC LIMIT ? OFFSET ?",
    ).all(id, Math.min(limit, LIMITS.maxPageSize), offset).map(asSummary);
  }
}
