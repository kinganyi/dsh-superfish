/**
 * Owner-only extension on the existing locked, mutation-tracked control handle.
 * The panel is the sole entry point. No shared memory, corpus, transcript mirroring,
 * event payloads or generic setting keys contain these conversations.
 */
import {
  CompanionError,
  isCompanionRecordKind,
  type CompanionQuestion,
  type CompanionArchive,
  type CompanionMessage,
  type CompanionPage,
  type CompanionPendingProposal,
  type CompanionProposalDismissal,
  type CompanionPreferences,
  type CompanionProfile,
  type CompanionProposal,
  type CompanionRecord,
  type CompanionRecordFilter,
  type CompanionRecordInput,
  type CompanionReply,
  type CompanionThread,
  type CompanionTurn,
  type CompanionTurnInput,
} from "../domain/companion.ts";
import { sha256Hex } from "../domain/hashing.ts";
import { generateUlid, nowIso } from "../domain/ids.ts";
import { buildMatchPlan, tokensColumn } from "../domain/search-provenance.ts";
import { ensureMigrations } from "./migrator.ts";
import { inImmediateTx, type SqlDatabase } from "./sqlite-engine.ts";
import { registerStoreDatabase } from "./store-database.ts";
import { makeSnippet, parseJsonSafe, strOrNull } from "./store-helpers.ts";

type Row = Record<string, unknown>;

// Wave2 Y-02: the companion schema (4 tables + contentless FTS5) is owned by control migration
// 0019, so it is checksum-verified by the same ledger as every other control table. This store
// only verifies schema_version and seeds the singleton owner identity on first use.
function initialize(db: SqlDatabase): void {
  // Standalone callers/tests may hand us an unmigrated handle; production already migrated in
  // SqliteStorage.open(). ensureMigrations is idempotent and must run outside the outer tx.
  ensureMigrations(db, "control");
  inImmediateTx(db, () => {
    const row = db.prepare("SELECT schema_version FROM sf_companion_profile WHERE singleton=1").get();
    if (row) {
      if (Number(row.schema_version) !== 1) {
        throw new CompanionError("CONFLICT", "身份档案缺失或版本不兼容，已停止写入。");
      }
      return;
    }
    // INSERT OR IGNORE loses the race gracefully if two handles construct the store at once:
    // the winner's identity is then read back and never overwritten.
    db.prepare("INSERT OR IGNORE INTO sf_companion_profile(singleton,schema_version,id,created_at) VALUES (1,1,?,?)")
      .run("sf_" + generateUlid(), nowIso());
    const seeded = db.prepare("SELECT schema_version FROM sf_companion_profile WHERE singleton=1").get();
    if (Number(seeded?.schema_version) !== 1) {
      throw new CompanionError("CONFLICT", "身份档案缺失或版本不兼容，已停止写入。");
    }
  });
}

function stringValue(value: unknown, max: number, label: string, empty = false): string {
  if (typeof value !== "string" || value.includes("\0") || !value.isWellFormed()
      || value.length > max || (!empty && !value.trim())) {
    throw new CompanionError("INVALID", `${label}格式不正确，请限制在 ${max} 字以内。`);
  }
  return value;
}

function questionHash(input: CompanionQuestion): string {
  if (input.delivery !== undefined && input.delivery !== "desktop-pet") {
    throw new CompanionError("INVALID", "未知的答复通道。");
  }
  return sha256Hex(JSON.stringify([
    stringValue(input.text, 8000, "消息"), input.threadId ?? null, input.previousId ?? null, input.originId ?? null,
    ...(input.includeLocalHistory ? [true] : []),
    ...(input.delivery === "desktop-pet" ? [input.delivery] : []),
  ]));
}

function flag(value: unknown): boolean {
  if (typeof value !== "boolean") throw new CompanionError("INVALID", "开关只能设为开启或关闭。");
  return value;
}

function page(options: CompanionPage, size: number, max = 100): [number, number] {
  const { limit = size, offset = 0 } = options;
  if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(offset) || offset < 0) {
    throw new CompanionError("INVALID", "分页参数不正确。");
  }
  return [Math.min(limit, max), offset];
}

function dueDate(value: string): string {
  const date = stringValue(value, 40, "约定日期");
  // Reject local wall-clock ambiguity and Date.parse's rollover of e.g. 02-31.
  const day = date.slice(0, 10);
  const clock = /T(\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.exec(date);
  const hour = clock ? Number(clock[1]) : 0;
  const minute = clock ? Number(clock[2]) : 0;
  const second = clock && clock[3] ? Number(clock[3]) : 0;
  if (!/^\d{4}-\d{2}-\d{2}(?:T\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d))?$/.test(date)
      || !clock && date.length > 10
      || hour > 23 || minute > 59 || second > 59
      || !Number.isFinite(Date.parse(date)) || !Number.isFinite(Date.parse(day))
      || new Date(day).toISOString().slice(0, 10) !== day) {
    throw new CompanionError("INVALID", "约定日期无效。");
  }
  return date.length === 10 ? date : new Date(date).toISOString();
}

const DISMISSAL_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const DISMISSAL_STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function dismissalMessageId(value: unknown): string {
  if (typeof value !== "string" || !DISMISSAL_ID.test(value)) {
    throw new CompanionError("INVALID", "消息标识无效。");
  }
  return value;
}

/** Only canonical 24-character UTC instants can cross the dismissal table CHECK. */
function dismissalStamp(value: unknown): string {
  if (typeof value !== "string" || !DISMISSAL_STAMP.test(value)) {
    throw new CompanionError("INVALID", "忽略时间无效。");
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || new Date(ms).toISOString() !== value) {
    throw new CompanionError("INVALID", "忽略时间无效。");
  }
  return value;
}

const VALIDITY_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
const VALIDITY_INSTANT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|([+-])(\d{2}):(\d{2}))$/;

function realCalendarDay(year: number, month: number, day: number): boolean {
  if (year < 1000 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const probe = new Date(Date.UTC(year, month - 1, day));
  return probe.getUTCFullYear() === year && probe.getUTCMonth() === month - 1 && probe.getUTCDate() === day;
}

/**
 * Normalize an owner-supplied "retain until" value to the stored UTC ISO-8601 instant.
 * A calendar day (YYYY-MM-DD) means that whole UTC day: 23:59:59.999Z. An instant must carry
 * an explicit Z or numeric offset; local wall-clock strings are rejected as ambiguous.
 */
export function normalizeValidUntil(value: string): string {
  const raw = stringValue(value, 40, "保留期限");
  const dayOnly = VALIDITY_DAY.exec(raw);
  if (dayOnly) {
    if (!realCalendarDay(Number(dayOnly[1]), Number(dayOnly[2]), Number(dayOnly[3]))) {
      throw new CompanionError("INVALID", "保留期限无效。");
    }
    return `${raw}T23:59:59.999Z`;
  }
  const instant = VALIDITY_INSTANT.exec(raw);
  if (!instant) throw new CompanionError("INVALID", "保留期限需要是 ISO 时间或 YYYY-MM-DD。");
  const year = Number(instant[1]); const month = Number(instant[2]); const day = Number(instant[3]);
  const hour = Number(instant[4]); const minute = Number(instant[5]); const second = instant[6] ? Number(instant[6]) : 0;
  const offsetHour = instant[10] ? Number(instant[10]) : 0; const offsetMinute = instant[11] ? Number(instant[11]) : 0;
  if (!realCalendarDay(year, month, day) || hour > 23 || minute > 59 || second > 59
      || offsetHour > 23 || offsetMinute > 59) {
    throw new CompanionError("INVALID", "保留期限无效。");
  }
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed)) throw new CompanionError("INVALID", "保留期限无效。");
  return new Date(parsed).toISOString();
}

function proposal(value: CompanionProposal): CompanionProposal {
  const { kind } = value;
  const text = stringValue(value.text, 4000, "建议");
  if (kind === "quiet") return { kind, text, quiet: flag(value.quiet) };
  if (kind === "theme" && (value.theme === "dark" || value.theme === "light" || value.theme === "auto")) {
    return { kind, text, theme: value.theme };
  }
  if (kind === "commitment" && value.dueAt !== undefined) return { kind, text, dueAt: dueDate(value.dueAt) };
  if (kind === "memory" || kind === "reflection" || kind === "commitment") return { kind, text };
  throw new CompanionError("INVALID", "无法识别这项建议。");
}

/**
 * Parse one stored proposal payload with the same rules used when a reply is committed.
 * Malformed or unsupported payloads yield null so one bad row never breaks a list query.
 */
export function parseStoredProposal(value: unknown): CompanionProposal | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  try {
    return proposal(value as CompanionProposal);
  } catch {
    return null;
  }
}

function replyDetails(reply: CompanionReply): string {
  if (!Array.isArray(reply.sources) || reply.sources.length > 20) {
    throw new CompanionError("INVALID", "单次答复最多引用 20 条来源。");
  }
  return JSON.stringify({
    ...(reply.localOnly ? {localOnly:true} : {}),
    model: reply.model === null ? null : stringValue(reply.model, 512, "模型"),
    sources: reply.sources.map((s) => ({
      kind: stringValue(s?.kind, 64, "来源类型"),
      id: stringValue(s?.id, 2048, "来源标识"),
      title: stringValue(s?.title, 1024, "来源标题", true),
      excerpt: stringValue(s?.excerpt, 2048, "来源片段", true),
      ...(typeof s?.signature === "string" && s.signature.trim()
        ? { signature: stringValue(s.signature, 128, "来源签名") }
        : {}),
    })),
    proposal: reply.proposal ? proposal(reply.proposal) : undefined,
    notice: reply.notice === undefined ? undefined : stringValue(reply.notice, 2048, "提示", true),
  });
}

function asThread(row: Row): CompanionThread {
  return {
    id: String(row.id), title: String(row.title),
    createdAt: String(row.created_at), updatedAt: String(row.updated_at),
  };
}

const messageQuery = `
  SELECT m.*, r.id AS saved_record_id, d.dismissed_at AS proposal_dismissed_at,
         f.forgotten_at AS forgotten_at FROM sf_companion_messages m
  LEFT JOIN sf_companion_records r ON r.message_id=m.id AND r.current=1
  LEFT JOIN sf_companion_proposal_dismissals d ON d.message_id=m.id
  LEFT JOIN sf_companion_forgotten_messages f ON f.message_id=m.id
`;

function asMessage(row: Row): CompanionMessage {
  return {
    ...parseJsonSafe<Partial<CompanionReply>>(row.details, {}),
    ...(row.saved_record_id ? { savedRecordId: String(row.saved_record_id) } : {}),
    proposalDismissed: row.proposal_dismissed_at != null,
    forgotten: row.forgotten_at != null,
    id: String(row.id), threadId: String(row.thread_id), role: row.role === "user" ? "user" : "assistant",
    createdAt: String(row.created_at), text: String(row.text),
  };
}

export interface CompanionForgottenMessage {
  readonly messageId: string;
  readonly forgottenAt: string;
  readonly recordId: string | null;
  readonly reason: string | null;
}

function asForgotten(row: Row): CompanionForgottenMessage {
  return {
    messageId: String(row.message_id),
    forgottenAt: String(row.forgotten_at),
    recordId: strOrNull(row.record_id),
    reason: strOrNull(row.reason),
  };
}

function asDismissal(row: Row): CompanionProposalDismissal {
  const note = strOrNull(row.note);
  return {
    messageId: String(row.message_id),
    dismissedAt: String(row.dismissed_at),
    ...(note === null ? {} : { note }),
  };
}

/** Existing owner-private message projection plus its persisted control-database sequence. */
export interface CompanionSequencedMessage extends CompanionMessage {
  readonly seq: number;
  /** True when a durable forget tombstone exists for this message (never erases the text). */
  readonly forgotten: boolean;
}

function asRecord(row: Row, nowMs: number): CompanionRecord {
  const validUntil = strOrNull(row.valid_until);
  const expiry = validUntil === null ? Number.NaN : Date.parse(validUntil);
  return {
    id: String(row.id), kind: row.kind as CompanionRecord["kind"], text: String(row.text),
    dueAt: strOrNull(row.due_at), done: row.done === 1, createdAt: String(row.created_at),
    updatedAt: String(row.updated_at), messageId: strOrNull(row.message_id), version: Number(row.version),
    validUntil,
    // Read-time projection: an unreadable stored instant fails closed for recall visibility.
    expired: validUntil !== null && (!Number.isFinite(expiry) || expiry <= nowMs),
  };
}

export class CompanionStore {
  private readonly db: SqlDatabase;
  private readonly clock: () => string;

  constructor(db: SqlDatabase, clock: () => string = nowIso) {
    initialize(db);
    this.db = db;
    this.clock = clock;
    registerStoreDatabase(this, db);
  }

  /** Epoch milliseconds for expiry checks; injectable so boundary tests need no sleeping. */
  private nowMs(): number {
    const parsed = Date.parse(this.clock());
    if (!Number.isFinite(parsed)) throw new CompanionError("CONFLICT", "系统时间无效。");
    return parsed;
  }

  private nowStamp(): string {
    return new Date(this.nowMs()).toISOString();
  }

  profile(): CompanionProfile {
    const row = this.db.prepare("SELECT * FROM sf_companion_profile WHERE singleton=1").get();
    if (!row) throw new CompanionError("NOT_FOUND", "身份档案缺失。");
    return {
      id: String(row.id), createdAt: String(row.created_at),
      modelRef: String(row.model_ref), quiet: row.quiet === 1, allowContext: row.allow_context === 1,
    };
  }

  configure(patch: Partial<CompanionPreferences>): CompanionProfile {
    return inImmediateTx(this.db, () => {
      const before = this.profile();
      const { modelRef = before.modelRef, quiet = before.quiet, allowContext = before.allowContext } = patch;
      this.db.prepare("UPDATE sf_companion_profile SET model_ref=?, quiet=?, allow_context=? WHERE singleton=1")
        .run(stringValue(modelRef, 512, "模型", true).trim(), +flag(quiet), +flag(allowContext));
      return this.profile();
    });
  }

  /** Owner search includes the full conversation, not just the generated title. */
  threads(options: CompanionPage & { readonly q?: string } = {}): CompanionThread[] {
    const q = stringValue(options.q ?? "", 8000, "关键词", true).trim();
    const filter = q ? `WHERE EXISTS (
      SELECT 1 FROM sf_companion_messages m WHERE m.thread_id=t.id AND instr(lower(m.text),lower(?))>0
    )` : "";
    return this.db.prepare(`
      SELECT t.* FROM sf_companion_threads t ${filter} ORDER BY t.updated_at DESC,t.id DESC LIMIT ? OFFSET ?
    `).all(...(q ? [q] : []), ...page(options, 50)).map(asThread);
  }

  getThread(id: string): CompanionThread | null {
    const row = this.db.prepare("SELECT * FROM sf_companion_threads WHERE id=?").get(id);
    return row ? asThread(row) : null;
  }

  messages(threadId: string, options: CompanionPage = {}): CompanionMessage[] {
    return this.db.prepare(`
      ${messageQuery} WHERE m.thread_id=? ORDER BY m.seq DESC LIMIT ? OFFSET ?
    `).all(threadId, ...page(options, 40)).reverse().map(asMessage);
  }

  /**
   * Read-only service projection that exposes the persisted message sequence required for
   * explicit summary coverage. Keeps the legacy `messages()` shape (and its page cap) unchanged.
   */
  messagesWithSeq(threadId: string): CompanionSequencedMessage[] {
    return this.db.prepare(
      `${messageQuery} WHERE m.thread_id=? ORDER BY m.seq ASC`,
    ).all(threadId).map((row) => ({
      ...asMessage(row), forgotten: row.forgotten_at != null, seq: Number(row.seq),
    }));
  }

  getMessage(id: string): CompanionMessage | null {
    const row = this.db.prepare(messageQuery + " WHERE m.id=?").get(id);
    return row ? asMessage(row) : null;
  }

  /**
   * Read-only provenance lookup: true when the message has a durable owner-forget tombstone.
   * The original message row/text/details are never modified or deleted by this fact.
   */
  isMessageForgotten(messageId: string): boolean {
    if (typeof messageId !== "string" || messageId.length === 0) return false;
    return !!this.db.prepare(
      "SELECT 1 AS forgotten FROM sf_companion_forgotten_messages WHERE message_id=?",
    ).get(messageId);
  }

  /**
   * Read-only list of tombstoned message ids, optionally restricted to one thread. Ordered by
   * message seq (then id) so callers get a deterministic, content-free projection.
   */
  forgottenMessageIds(threadId?: string): string[] {
    if (threadId !== undefined) {
      return this.db.prepare(`
        SELECT f.message_id AS message_id FROM sf_companion_forgotten_messages f
        JOIN sf_companion_messages m ON m.id=f.message_id
        WHERE m.thread_id=? ORDER BY m.seq ASC, f.message_id ASC
      `).all(threadId).map((row) => String(row.message_id));
    }
    return this.db.prepare(`
      SELECT f.message_id AS message_id FROM sf_companion_forgotten_messages f
      LEFT JOIN sf_companion_messages m ON m.id=f.message_id
      ORDER BY m.thread_id ASC, m.seq ASC, f.message_id ASC
    `).all().map((row) => String(row.message_id));
  }

  /**
   * Owner-trusted store API: persist an append-only forget tombstone for one existing message.
   * Idempotent (an existing tombstone is returned unchanged); repeated calls never rewrite the
   * original timestamp/record. The message body is never read, copied or modified. Returns
   * `true` once the tombstone exists; throws for invalid input or storage failures.
   */
  markMessageForgotten(
    messageId: string,
    options: { readonly recordId?: string | null; readonly reason?: string | null; readonly now?: string } = {},
  ): boolean {
    const id = dismissalMessageId(messageId);
    if (typeof options !== "object" || options === null || Array.isArray(options)) {
      throw new CompanionError("INVALID", "遗忘消息请求格式无效。");
    }
    const rawRecordId = options.recordId;
    if (rawRecordId !== undefined && rawRecordId !== null
        && (typeof rawRecordId !== "string" || rawRecordId.length === 0 || rawRecordId.length > 128
          || rawRecordId.includes("\0") || !rawRecordId.isWellFormed())) {
      throw new CompanionError("INVALID", "遗忘来源标识无效。");
    }
    const rawReason = options.reason;
    if (rawReason !== undefined && rawReason !== null
        && (typeof rawReason !== "string" || rawReason.length === 0 || rawReason.length > 200
          || rawReason.includes("\0") || !rawReason.isWellFormed())) {
      throw new CompanionError("INVALID", "遗忘原因无效。");
    }
    const now = options.now === undefined ? this.nowStamp() : dismissalStamp(options.now);
    return inImmediateTx(this.db, () => {
      const existing = this.db.prepare(
        "SELECT 1 AS ok FROM sf_companion_forgotten_messages WHERE message_id=?",
      ).get(id);
      if (existing) return true;
      if (!this.db.prepare("SELECT 1 AS ok FROM sf_companion_messages WHERE id=?").get(id)) {
        throw new CompanionError("NOT_FOUND", "来源消息已不存在。");
      }
      this.db.prepare(`
        INSERT INTO sf_companion_forgotten_messages(message_id,forgotten_at,record_id,reason)
        VALUES (?,?,?,?)
      `).run(id, now, rawRecordId ?? null, rawReason ?? null);
      return true;
    });
  }

  /**
   * Persist the owner's decision to ignore one ordinary pending proposal. This is a trusted
   * store API with no owner/actor parameter: owner authentication stays at the route. The
   * original assistant message and its proposal details are never changed or deleted.
   * Repeating the call returns the existing tombstone without rewriting it.
   */
  dismissPendingProposal(
    messageId: string,
    options: { readonly note?: string; readonly now?: string } = {},
  ): CompanionProposalDismissal {
    const id = dismissalMessageId(messageId);
    if (typeof options !== "object" || options === null || Array.isArray(options)) {
      throw new CompanionError("INVALID", "忽略请求格式无效。");
    }
    const rawNote = options.note;
    const note = rawNote === undefined ? null : stringValue(rawNote, 500, "备注").trim();
    const now = options.now === undefined ? this.nowStamp() : dismissalStamp(options.now);
    return inImmediateTx(this.db, () => {
      const existing = this.db.prepare(
        "SELECT * FROM sf_companion_proposal_dismissals WHERE message_id=?",
      ).get(id);
      if (existing) return asDismissal(existing);
      const source = this.db.prepare(
        "SELECT role, details FROM sf_companion_messages WHERE id=?",
      ).get(id);
      if (!source || source.role !== "assistant") {
        throw new CompanionError("NOT_FOUND", "没有找到这条 SuperFish 回复。");
      }
      let details: Record<string, unknown> | null = null;
      try {
        const parsed: unknown = JSON.parse(String(source.details ?? "null"));
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
          details = parsed as Record<string, unknown>;
        }
      } catch {
        details = null;
      }
      const rawProposal = details?.proposal;
      const pending = parseStoredProposal(rawProposal);
      if (!pending) {
        if (rawProposal !== undefined && rawProposal !== null) {
          throw new CompanionError("INVALID", "无法识别这项建议。");
        }
        throw new CompanionError("NOT_FOUND", "这条回复没有待确认的建议。");
      }
      if (pending.kind !== "memory" && pending.kind !== "commitment" && pending.kind !== "reflection") {
        throw new CompanionError("INVALID", "这项建议会影响 SuperFish 设置，请使用对应的设置确认入口。");
      }
      const saved = this.db.prepare(
        "SELECT id FROM sf_companion_records WHERE message_id=? AND current=1",
      ).get(id);
      if (saved) throw new CompanionError("CONFLICT", "这条建议已经保存，可在 SuperFish 主页管理。");
      if (this.isMessageForgotten(id)) {
        throw new CompanionError("CONFLICT", "这条消息的内容已被遗忘，不能再保存或忽略其中的建议。");
      }
      this.db.prepare(
        "INSERT INTO sf_companion_proposal_dismissals(message_id,dismissed_at,note) VALUES (?,?,?)",
      ).run(id, now, note);
      return asDismissal(this.db.prepare(
        "SELECT * FROM sf_companion_proposal_dismissals WHERE message_id=?",
      ).get(id)!);
    });
  }

  /**
   * Read-only provenance lookup: the owning thread id of a message, or null when it is gone.
   * Returns no message text, details or sources; used by owner-trusted forget propagation.
   */
  threadIdOfMessage(messageId: string): string | null {
    if (typeof messageId !== "string" || messageId.length === 0) return null;
    const row = this.db.prepare("SELECT thread_id FROM sf_companion_messages WHERE id=?").get(messageId);
    return row ? String(row.thread_id) : null;
  }

  /**
   * Read-only owner-home list of ordinary pending proposals (memory/commitment/reflection).
   * Settings proposals, already-saved messages, malformed details and invalid proposals are
   * skipped. Persisted owner dismissals are excluded too. Only display fields are projected;
   * no conversation body or source excerpts leave this query.
   */
  pendingProposals(options: { readonly limit?: number } = {}): CompanionPendingProposal[] {
    const requested = options.limit;
    const limit = requested === undefined || !Number.isFinite(requested)
      ? 10
      : Math.min(50, Math.max(1, Math.trunc(requested)));
    const rows = this.db.prepare(`
      SELECT m.id AS message_id, m.thread_id AS thread_id, m.created_at AS created_at,
             m.details AS details, t.title AS thread_title
      FROM sf_companion_messages m
      JOIN sf_companion_threads t ON t.id = m.thread_id
      LEFT JOIN sf_companion_records r ON r.message_id = m.id AND r.current = 1
      LEFT JOIN sf_companion_proposal_dismissals d ON d.message_id = m.id
      LEFT JOIN sf_companion_forgotten_messages f ON f.message_id = m.id
      WHERE m.role = 'assistant'
        AND r.id IS NULL
        AND d.message_id IS NULL
        AND f.message_id IS NULL
        AND m.details IS NOT NULL
        AND CASE WHEN json_valid(m.details) THEN json_extract(m.details, '$.proposal') END IS NOT NULL
      ORDER BY m.created_at DESC, m.seq DESC
    `).all();
    const pending: CompanionPendingProposal[] = [];
    for (const row of rows) {
      if (pending.length >= limit) break;
      let details: unknown;
      try {
        details = JSON.parse(String(row.details));
      } catch {
        continue;
      }
      if (typeof details !== "object" || details === null || Array.isArray(details)) continue;
      const parsed = parseStoredProposal((details as { proposal?: unknown }).proposal);
      if (!parsed || (parsed.kind !== "memory" && parsed.kind !== "commitment" && parsed.kind !== "reflection")) continue;
      pending.push({
        messageId: String(row.message_id),
        threadId: String(row.thread_id),
        threadTitle: String(row.thread_title),
        kind: parsed.kind,
        text: parsed.text,
        ...(parsed.dueAt === undefined ? {} : { dueAt: parsed.dueAt }),
        createdAt: String(row.created_at),
      });
    }
    return pending;
  }

  replayTurn(input: CompanionQuestion): CompanionTurn | null {
    return this.findTurn(input.requestId, questionHash(input));
  }

  private findTurn(requestId: string, expectedHash: string): CompanionTurn | null {
    // Use the shared message projection so replayed turns keep `savedRecordId` (the current
    // record confirmation linked to the assistant message), identical to `messages()`/`getMessage()`.
    const rows = this.db.prepare(messageQuery + " WHERE m.request_id=? ORDER BY m.seq")
      .all(stringValue(requestId, 128, "请求标识"));
    if (!rows.length) return null;
    if (rows[0].request_hash !== expectedHash) {
      throw new CompanionError("CONFLICT", "请求标识已用于另一轮对话。");
    }
    const thread = this.getThread(String(rows[0].thread_id));
    if (!thread || rows.length !== 2 || rows[0].role !== "user" || rows[1].role !== "assistant"
        || rows[1].thread_id !== thread.id) {
      throw new CompanionError("CONFLICT", "该轮对话不完整。");
    }
    return { thread, user: asMessage(rows[0]), assistant: asMessage(rows[1]) };
  }

  /** Commit only after inference. No lock or partial message is held during a network call. */
  commitTurn(input: CompanionTurnInput): CompanionTurn {
    const { requestId, text, reply } = input;
    const hash = questionHash(input);
    return inImmediateTx(this.db, () => {
      const existing = this.findTurn(requestId, hash);
      if (existing) return existing;
      // Optimistic-concurrency CAS inside the commit transaction: `previousId` must still be the
      // thread's newest message. Two asks can pass the pre-inference check in parallel; the
      // slower one would otherwise append a second reply onto a thread that has already moved on.
      if (input.threadId == null) {
        if (input.previousId != null) {
          throw new CompanionError("CONFLICT", "这段对话已在别处更新，请重新打开后继续。");
        }
      } else {
        const latest = this.db
          .prepare("SELECT id FROM sf_companion_messages WHERE thread_id=? ORDER BY seq DESC LIMIT 1")
          .get(input.threadId);
        const latestId: string | undefined = latest ? String(latest.id) : undefined;
        if (input.previousId !== latestId) {
          throw new CompanionError("CONFLICT", "这段对话已在别处更新，请重新打开后继续。");
        }
      }
      const now = nowIso();
      const id = input.threadId
        ?? (input.newThreadId === undefined
          ? "ct_" + generateUlid()
          : stringValue(input.newThreadId, 128, "对话标识"));
      if (input.threadId == null) {
        this.db.prepare("INSERT INTO sf_companion_threads(id,title,created_at,updated_at) VALUES (?,?,?,?)")
          .run(id, makeSnippet(text, 40).toWellFormed(), now, now);
      } else {
        const result = this.db.prepare("UPDATE sf_companion_threads SET updated_at=? WHERE id=?").run(now, id);
        if (!result.changes) throw new CompanionError("NOT_FOUND", "对话已不存在。");
      }
      const insert = this.db.prepare(`
        INSERT INTO sf_companion_messages(id,thread_id,request_id,request_hash,role,text,created_at,details)
        VALUES (?,?,?,?,?,?,?,?)
      `);
      insert.run("cm_" + generateUlid(), id, requestId, hash, "user", text, now, null);
      insert.run("cm_" + generateUlid(), id, requestId, null, "assistant",
        stringValue(reply?.text, 32000, "答复"), now, replyDetails(reply));
      return this.findTurn(requestId, hash)!;
    });
  }

  deleteThread(id: string): boolean {
    // FK CASCADE removes both sides, request keys and sources. Independently saved records
    // survive with their obsolete message link nulled on ALL versions.
    return !!this.db.prepare("DELETE FROM sf_companion_threads WHERE id=?").run(id).changes;
  }

  records(options: CompanionRecordFilter = {}): CompanionRecord[] {
    const q = stringValue(options.q ?? "", 8000, "关键词", true).trim();
    const clauses = ["current=1"];
    const values: string[] = [];
    const nowMs = this.nowMs();
    const now = new Date(nowMs).toISOString();
    if (options.kind) {
      clauses.push("kind=?");
      values.push(options.kind);
    }
    if (options.openOnly) clauses.push("kind='commitment' AND done=0");
    if (options.includeExpired === false) {
      clauses.push("(valid_until IS NULL OR valid_until > ?)");
      values.push(now);
    }
    if (q) {
      clauses.push("instr(lower(text), lower(?))>0");
      values.push(q);
    }
    return this.db.prepare(`
      SELECT * FROM sf_companion_records WHERE ${clauses.join(" AND ")} ORDER BY ${options.openOnly ? "due_at IS NULL, CASE WHEN length(due_at)=10 THEN julianday(due_at,'utc') ELSE julianday(due_at) END," : ""} seq DESC LIMIT ? OFFSET ?
    `).all(...values, ...page(options, 50)).map((row) => asRecord(row, nowMs));
  }

  /** Absolute times use UTC; a calendar day begins at local midnight. */
  dueCommitments(limit = 8): CompanionRecord[] {
    const nowMs = this.nowMs();
    const now = new Date(nowMs);
    const cutoff = now.toISOString();
    const day = new Date(now.valueOf() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
    return this.db.prepare(`
      SELECT * FROM sf_companion_records
        WHERE current=1 AND kind='commitment' AND done=0 AND due_at IS NOT NULL
          AND (valid_until IS NULL OR valid_until > ?)
          AND (CASE WHEN length(due_at)=10 THEN due_at<=? ELSE due_at<=? END)
        ORDER BY CASE WHEN length(due_at)=10 THEN julianday(due_at,'utc') ELSE julianday(due_at) END, seq
        LIMIT ?
    `).all(cutoff, day, cutoff, page({ limit }, 8)[0]).map((row) => asRecord(row, nowMs));
  }

  getRecord(id: string): CompanionRecord | null {
    const row = this.db.prepare("SELECT * FROM sf_companion_records WHERE id=? AND current=1").get(id);
    return row ? asRecord(row, this.nowMs()) : null;
  }

  history(id: string): CompanionRecord[] {
    const nowMs = this.nowMs();
    return this.db.prepare("SELECT * FROM sf_companion_records WHERE id=? ORDER BY version DESC")
      .all(id).map((row) => asRecord(row, nowMs));
  }

  /** A suggestion never enters recall until the owner confirms it through this separate write. */
  saveRecord(input: CompanionRecordInput): CompanionRecord {
    const { kind, id } = input;
    if (!isCompanionRecordKind(kind)) {
      throw new CompanionError("INVALID", "记录类型无效。");
    }
  const text = stringValue(input.text, kind === "origin" ? 32000 : 4000, "记录");
    return inImmediateTx(this.db, () => {
      const prev = id === undefined ? null : this.getRecord(stringValue(id, 128, "记录标识"));
      if (id !== undefined && !prev) throw new CompanionError("NOT_FOUND", "记录已不存在。");
      if (prev && input.version !== prev.version) {
        throw new CompanionError("CONFLICT", "记录已更新，请刷新后再编辑。");
      }

      const { messageId = prev?.messageId ?? null, dueAt = prev?.dueAt ?? null, done = prev?.done ?? false } = input;
      if (prev && (prev.kind !== kind || prev.messageId !== messageId)) {
        throw new CompanionError("INVALID", "不能更改记录类型或原始消息。");
      }
      if (typeof messageId === "string" && this.isMessageForgotten(messageId)) {
        throw new CompanionError("CONFLICT", "这条消息的内容已被遗忘，不能保存为记录。");
      }
      if (kind !== "commitment" && (dueAt !== null || done)) {
        throw new CompanionError("INVALID", "只有约定可以设置到期时间或完成状态。");
      }
      const deadline = dueAt === null ? null : dueDate(dueAt);
      flag(done);
      // Validity is an ordinary-memory-only projection. `null` on any other kind is a harmless
      // no-op (clients echo the full record while toggling a commitment); a real expiry is refused.
      let validUntil: string | null = prev?.validUntil ?? null;
      if (input.validUntil !== undefined) {
        if (input.validUntil === null) {
          validUntil = null;
        } else if (kind !== "memory") {
          throw new CompanionError("INVALID", "只有记忆可以设置保留期限。");
        } else {
          validUntil = normalizeValidUntil(input.validUntil);
        }
      }
      if (kind !== "memory" && validUntil !== null) {
        throw new CompanionError("INVALID", "只有记忆可以设置保留期限。");
      }
      const nowMs = this.nowMs();
      if (messageId !== null && !prev) {
        const sourceMessageId = stringValue(messageId, 128, "消息标识");
        const dismissed = this.db.prepare(
          "SELECT 1 FROM sf_companion_proposal_dismissals WHERE message_id=?",
        ).get(sourceMessageId);
        if (dismissed) {
          throw new CompanionError("CONFLICT", "这条建议已被忽略，不能保存。");
        }
        if (!this.getMessage(sourceMessageId)) {
          throw new CompanionError("NOT_FOUND", "来源消息已不存在。");
        }
        const source = this.db.prepare("SELECT * FROM sf_companion_records WHERE message_id=? AND current=1")
          .get(sourceMessageId);
        if (source) {
          const existing = asRecord(source, nowMs);
          if (existing.kind === kind && existing.text === text && existing.dueAt === deadline
              && existing.done === done && existing.validUntil === validUntil) {
            return existing;
          }
          throw new CompanionError("CONFLICT", "这条消息已保存，请编辑已有记录。");
        }
      }
      if (prev) {
        if (prev.text === text && prev.dueAt === deadline && prev.done === done && prev.validUntil === validUntil) return prev;
        // A newly chosen expiry must be in the future; keeping an already-stored (possibly past)
        // value while editing text is allowed. Clearing it is always allowed.
        if (validUntil !== prev.validUntil && validUntil !== null && Date.parse(validUntil) <= nowMs) {
          throw new CompanionError("INVALID", "保留期限需要晚于当前时间。");
        }
        this.removeIndex(prev.id);
        this.db.prepare("UPDATE sf_companion_records SET current=0 WHERE id=? AND current=1").run(prev.id);
      } else if (validUntil !== null && Date.parse(validUntil) <= nowMs) {
        throw new CompanionError("INVALID", "保留期限需要晚于当前时间。");
      }
      const now = new Date(nowMs).toISOString();
      const recordId = prev?.id ?? "cr_" + generateUlid();
      const inserted = this.db.prepare(`
        INSERT INTO sf_companion_records(id,kind,text,due_at,valid_until,done,created_at,updated_at,message_id,version,current)
        VALUES (?,?,?,?,?,?,?,?,?,?,1)
      `).run(recordId, kind, text, deadline, validUntil, +done, prev?.createdAt ?? now, now, messageId, (prev?.version ?? 0) + 1);
      if (kind !== "origin") {
        this.db.prepare("INSERT INTO sf_companion_recall(rowid,tokens) VALUES (?,?)")
          .run(inserted.lastInsertRowid, tokensColumn("", text));
      }
      return this.getRecord(recordId)!;
    });
  }

  private removeIndex(id: string): void {
    this.db.prepare(`
      DELETE FROM sf_companion_recall WHERE rowid IN (
        SELECT seq FROM sf_companion_records WHERE id=? AND current=1 AND kind!='origin'
      )
    `).run(id);
  }

  deleteRecord(id: string): boolean {
    return inImmediateTx(this.db, () => {
      this.removeIndex(id);
      return !!this.db.prepare("DELETE FROM sf_companion_records WHERE id=?").run(id).changes;
    });
  }

  /**
   * Only current owner-confirmed records, never archives or chat history. Keep this
   * separate from generic FTS so both the local index and the permission stay private.
   */
  recall(q = "", limit = 8): CompanionRecord[] {
    if (!this.profile().allowContext) return [];
    return this.ownerRecall(q, Math.min(limit, 20), false);
  }

  ownerRecall(q: string, limit = 40, includeDone = true): CompanionRecord[] {
    const [size] = page({ limit }, 8, 100);
    const nowMs = this.nowMs();
    const now = new Date(nowMs).toISOString();
    const found = new Map<string, CompanionRecord>();
    const add = (rows: CompanionRecord[]): void => {
      for (const row of rows) if (found.size < size) found.set(row.id, row);
    };
    const plan = buildMatchPlan(q.slice(0, 1024));
    if (plan.ok && plan.matchExpr) {
      // `recall()` (includeDone=false) is the only path model prompts can see. FTS hits must
      // obey the same done filter as the due/fallback queries below; `ownerRecall` may ask
      // for completed commitments explicitly because its output stays on this machine.
      add(this.db.prepare(`
        SELECT r.* FROM sf_companion_recall f JOIN sf_companion_records r ON r.seq=f.rowid
        WHERE sf_companion_recall MATCH ? AND r.current=1 AND r.kind!='origin'
          ${includeDone ? "" : "AND r.done=0"}
          AND (r.valid_until IS NULL OR r.valid_until > ?)
        ORDER BY rank,r.seq DESC LIMIT ?
      `).all(plan.matchExpr, now, size).map((row) => asRecord(row, nowMs)));
    }
    if (found.size < size) add(this.dueCommitments(size));
    if (includeDone) {
      for (const kind of ["memory", "commitment", "reflection"] as const) {
        if (found.size < size) add(this.records({kind, limit: Math.floor(size / 4) || 1, includeExpired: false}));
      }
    }
    if (found.size < size) {
      add(this.db.prepare(`
        SELECT * FROM sf_companion_records WHERE current=1 AND kind!='origin' AND done=0
          AND (valid_until IS NULL OR valid_until > ?)
        ORDER BY seq DESC LIMIT ?
      `).all(now, size).map((row) => asRecord(row, nowMs)));
    }
    return Array.from(found.values());
  }

  /** No page cap here. The locked control DB has a single synchronous writer. */
  exportArchive(): CompanionArchive {
    const nowMs = this.nowMs();
    return {
      format: "superfish-companion/1",
      exportedAt: nowIso(),
      profile: this.profile(),
      threads: this.db.prepare("SELECT * FROM sf_companion_threads ORDER BY created_at,id").all().map(asThread),
      messages: this.db.prepare(messageQuery + " ORDER BY m.seq").all().map(asMessage),
      records: this.db.prepare("SELECT * FROM sf_companion_records WHERE current=1 ORDER BY seq").all().map((row) => asRecord(row, nowMs)),
      revisions: this.db.prepare("SELECT * FROM sf_companion_records WHERE current=0 ORDER BY seq").all().map((row) => asRecord(row, nowMs)),
    };
  }
}
