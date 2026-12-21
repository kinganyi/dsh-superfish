/**
 * Owner-scoped Companion attempt ledger and model-run accounting store (control DB).
 *
 * All writes return the repository's DomainResult envelope; expected validation, ownership,
 * idempotency and state-machine failures never throw. Reads return safe views directly (or null)
 * and never select `input_digest` into a public projection. Every state transition runs inside
 * BEGIN IMMEDIATE with a version CAS, and the SQL triggers independently reject illegal edges,
 * terminal rewrites and deletes. No method invokes a model, sends a request, retries a send or
 * writes into the existing Companion message/thread tables.
 *
 * Trust boundary: `options.ownerId` is the host-authenticated owner. Inputs carrying `ownerId`
 * are additionally checked against it. `routeMeta` and model-run fields are bounded metadata;
 * callers must never pass prompts, completions, reasoning text, tool arguments or keys here.
 */
import {
  COMPANION_ATTEMPT_DELIVERIES,
  COMPANION_ATTEMPT_FINISH_KINDS,
  COMPANION_ATTEMPT_LIMITS,
  COMPANION_ATTEMPT_REASON_CODES,
  COMPANION_ATTEMPT_STATES,
  COMPANION_ATTEMPT_SURFACES,
  COMPANION_ATTEMPT_TERMINAL_STATES,
  COMPANION_MODEL_ENGINES,
  COMPANION_MODEL_FALLBACK_KINDS,
  CompanionAttemptError,
  type BeginCompanionAttemptInput,
  type BeginCompanionAttemptResult,
  type CompanionAttemptDelivery,
  type CompanionAttemptFinishKind,
  type CompanionAttemptListOptions,
  type CompanionAttemptReasonCode,
  type CompanionAttemptReasonInput,
  type CompanionAttemptRecovery,
  type CompanionAttemptRouteMeta,
  type CompanionAttemptState,
  type CompanionAttemptSurface,
  type CompanionAttemptUsage,
  type CompanionAttemptView,
  type CompanionModelEngine,
  type CompanionModelFallbackKind,
  type CompanionModelRunView,
  type ExplicitRetryCompanionAttemptInput,
  type FinalizeCompanionAttemptInput,
  type MarkCompanionAttemptReceivingInput,
  type MarkCompanionAttemptSentInput,
  type RecordCompanionModelRunInput,
  type RecoverStaleCompanionAttemptsInput,
  type RecoverStaleCompanionAttemptsResult,
} from "../domain/companion-attempt.ts";
import { errResult, okResult, type DomainResult } from "../domain/types.ts";
import { generateUlid, nowIso } from "../domain/ids.ts";
import { ensureMigrations } from "./migrator.ts";
import { inImmediateTx, type SqlDatabase } from "./sqlite-engine.ts";
import { strOrNull } from "./store-helpers.ts";

type Row = Record<string, unknown>;

export interface CompanionAttemptStoreOptions {
  /** Host-authenticated owner id. Every read/write in this store is scoped to it. */
  readonly ownerId: string;
  /** ISO timestamp source; injectable for deterministic tests. */
  readonly now?: () => string;
  /** Attempt id factory; defaults to `att_<ULID>`. */
  readonly newId?: () => string;
}

interface ParsedIso {
  readonly iso: string;
  readonly ms: number;
}

const UNSAFE_TEXT = /[\u0000-\u001F\u007F-\u009F\u061C\u202A-\u202E\u2066-\u2069]/u;
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const DB_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const DIGEST = /^[0-9a-f]{64}$/;
const TOKEN_FIELDS = [
  "inputTokens",
  "outputTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
  "reasoningTokens",
] as const;
type TokenField = (typeof TOKEN_FIELDS)[number];

const TERMINAL_STATES: ReadonlySet<string> = new Set(COMPANION_ATTEMPT_TERMINAL_STATES);

function invalid(message: string, detail?: Readonly<Record<string, unknown>>): never {
  throw new CompanionAttemptError("ATTEMPT_INVALID", message, detail);
}

function forbidden(message: string): never {
  throw new CompanionAttemptError("ATTEMPT_FORBIDDEN", message);
}

function notFound(message = "Companion 尝试不存在"): never {
  throw new CompanionAttemptError("ATTEMPT_NOT_FOUND", message);
}

function invalidState(message: string): never {
  throw new CompanionAttemptError("INVALID_STATE", message);
}

function modelRunConflict(message: string): never {
  throw new CompanionAttemptError("MODEL_RUN_CONFLICT", message);
}

function conflict(message: string): never {
  throw new CompanionAttemptError("ATTEMPT_CONFLICT", message);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function exactKeys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) invalid(`${label} 含不允许的字段`, { field: label, key: String(key).slice(0, 64) });
  }
}

function textValue(value: unknown, max: number, field: string, canonical = true): string {
  if (typeof value !== "string") invalid(`${field} 必须为字符串`, { field });
  if (!value.isWellFormed()) invalid(`${field} 包含非法 UTF-16`, { field });
  if (UNSAFE_TEXT.test(value)) invalid(`${field} 包含控制字符或方向覆盖字符`, { field });
  const normalized = canonical ? value : value.trim();
  if (normalized.trim().length === 0) invalid(`${field} 不能为空`, { field });
  if (normalized.length > max) invalid(`${field} 长度不能超过 ${max} 字符`, { field, max });
  if (canonical && normalized !== normalized.trim()) invalid(`${field} 首尾不能含空白`, { field });
  return normalized;
}

function canonicalId(value: unknown, max: number, field: string): string {
  const id = textValue(value, max, field);
  if (/\s/u.test(id)) invalid(`${field} 不能包含空白`, { field });
  return id;
}

function parseIso(value: unknown, field: string): ParsedIso {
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

function parseFinishKind(value: unknown): CompanionAttemptFinishKind {
  if (typeof value !== "string" || !(COMPANION_ATTEMPT_FINISH_KINDS as readonly string[]).includes(value)) {
    invalid("finishKind 不在白名单内", { field: "finishKind" });
  }
  return value as CompanionAttemptFinishKind;
}

function parseEngine(value: unknown): CompanionModelEngine {
  if (typeof value !== "string" || !(COMPANION_MODEL_ENGINES as readonly string[]).includes(value)) {
    invalid("engine 必须为 direct 或 native", { field: "engine" });
  }
  return value as CompanionModelEngine;
}

function parseFallbackKind(value: unknown): CompanionModelFallbackKind {
  if (typeof value !== "string" || !(COMPANION_MODEL_FALLBACK_KINDS as readonly string[]).includes(value)) {
    invalid("fallbackKind 不在白名单内", { field: "fallbackKind" });
  }
  return value as CompanionModelFallbackKind;
}

function parseReasonCode(value: unknown): CompanionAttemptReasonCode {
  if (typeof value !== "string" || !(COMPANION_ATTEMPT_REASON_CODES as readonly string[]).includes(value)) {
    invalid("reasonCode 不在安全白名单内", { field: "reasonCode" });
  }
  return value as CompanionAttemptReasonCode;
}

function parseSurface(value: unknown): CompanionAttemptSurface {
  if (typeof value !== "string" || !(COMPANION_ATTEMPT_SURFACES as readonly string[]).includes(value)) {
    invalid("surface 不在白名单内", { field: "surface" });
  }
  return value as CompanionAttemptSurface;
}

function parseDelivery(value: unknown): CompanionAttemptDelivery | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !(COMPANION_ATTEMPT_DELIVERIES as readonly string[]).includes(value)) {
    invalid("delivery 不在白名单内", { field: "delivery" });
  }
  return value as CompanionAttemptDelivery;
}

function parseOptionalId(value: unknown, max: number, field: string): string | null {
  if (value === undefined || value === null) return null;
  return canonicalId(value, max, field);
}

function parseRouteMeta(value: unknown): CompanionAttemptRouteMeta | null {
  if (value === undefined) return null;
  if (!isPlainRecord(value)) invalid("routeMeta 必须为普通对象", { field: "routeMeta" });
  exactKeys(value, ["engine", "providerRoute", "modelRef", "fallbackKind"], "routeMeta");
  const engine = parseEngine(value.engine);
  const providerRoute = textValue(value.providerRoute, COMPANION_ATTEMPT_LIMITS.maxRouteFieldLength, "routeMeta.providerRoute");
  const modelRef = textValue(value.modelRef, COMPANION_ATTEMPT_LIMITS.maxRouteFieldLength, "routeMeta.modelRef");
  let fallbackKind: CompanionModelFallbackKind | null = null;
  if (value.fallbackKind !== undefined && value.fallbackKind !== null) {
    fallbackKind = parseFallbackKind(value.fallbackKind);
  }
  return { engine, providerRoute, modelRef, fallbackKind };
}

/** Nullable non-negative integer metric: undefined stays undefined when omitted. */
function parseMetric(value: unknown, field: string): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || !Number.isSafeInteger(value) || value < 0) {
    invalid(`${field} 必须为不小于 0 的有限安全整数或 null`, { field });
  }
  return value;
}

function parseLeaseMs(value: unknown): number {
  if (value === undefined) return COMPANION_ATTEMPT_LIMITS.defaultLeaseMs;
  if (
    typeof value !== "number" || !Number.isSafeInteger(value)
    || value < 0 || value > COMPANION_ATTEMPT_LIMITS.maxLeaseMs
  ) {
    invalid("leaseMs 必须为非负安全整数且不超过上限", { field: "leaseMs" });
  }
  return value;
}

function parseStaleMs(value: unknown, fallback: number, field: string): number {
  if (value === undefined) return fallback;
  if (
    typeof value !== "number" || !Number.isSafeInteger(value)
    || value < 0 || value > COMPANION_ATTEMPT_LIMITS.maxStaleMs
  ) {
    invalid(`${field} 必须为非负安全整数且不超过上限`, { field });
  }
  return value;
}

function parseUsage(value: unknown): CompanionAttemptUsage {
  if (!isPlainRecord(value)) invalid("usage 必须为普通对象", { field: "usage" });
  exactKeys(value, TOKEN_FIELDS, "usage");
  const out: Partial<Record<TokenField, number | null>> = {};
  for (const key of TOKEN_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(value, key)) {
      const metric = parseMetric(value[key], `usage.${key}`);
      if (metric !== undefined) out[key] = metric;
    }
  }
  return out;
}

function sameNullableString(a: unknown, b: string | null): boolean {
  return (a === null || a === undefined) ? b === null : String(a) === b;
}

function assertClusterBinding(row: Row, expected: {
  readonly threadId: string;
  readonly previousMessageId: string | null;
  readonly surface: string;
  readonly delivery: string | null;
  readonly digest: string;
}): boolean {
  return String(row.thread_id) === expected.threadId
    && sameNullableString(row.previous_message_id, expected.previousMessageId)
    && String(row.surface) === expected.surface
    && sameNullableString(row.delivery, expected.delivery)
    && String(row.input_digest) === expected.digest;
}

function asAttemptView(row: Row): CompanionAttemptView {
  const routeEngine = strOrNull(row.route_engine);
  const routeMeta: CompanionAttemptRouteMeta | null = routeEngine === null
    ? null
    : {
        engine: routeEngine as CompanionModelEngine,
        providerRoute: String(row.route_provider),
        modelRef: String(row.route_model),
        fallbackKind: strOrNull(row.route_fallback_kind) as CompanionModelFallbackKind | null,
      };
  return {
    id: String(row.id),
    ownerId: String(row.owner_id),
    requestId: String(row.request_id),
    threadId: String(row.thread_id),
    previousMessageId: strOrNull(row.previous_message_id),
    surface: String(row.surface) as CompanionAttemptSurface,
    delivery: strOrNull(row.delivery) as CompanionAttemptDelivery | null,
    state: String(row.state) as CompanionAttemptState,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    sentAt: strOrNull(row.sent_at),
    finishedAt: strOrNull(row.finished_at),
    leaseExpiresAt: strOrNull(row.lease_expires_at),
    assistantMessageId: strOrNull(row.assistant_message_id),
    turnId: strOrNull(row.turn_id),
    finishKind: strOrNull(row.finish_kind) as CompanionAttemptFinishKind | null,
    errorCode: strOrNull(row.error_code) as CompanionAttemptReasonCode | null,
    parentAttemptId: strOrNull(row.parent_attempt_id),
    routeMeta,
    version: Number(row.version),
  };
}

function nullableNumber(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value);
}

function asModelRunView(row: Row): CompanionModelRunView {
  return {
    attemptId: String(row.attempt_id),
    ownerId: String(row.owner_id),
    engine: strOrNull(row.engine) as CompanionModelEngine | null,
    providerRoute: strOrNull(row.provider_route),
    modelRef: strOrNull(row.model_ref),
    startedAt: String(row.started_at),
    endedAt: String(row.ended_at),
    firstTokenAt: strOrNull(row.first_token_at),
    finishKind: String(row.finish_kind) as CompanionAttemptFinishKind,
    inputTokens: nullableNumber(row.input_tokens),
    outputTokens: nullableNumber(row.output_tokens),
    cacheReadTokens: nullableNumber(row.cache_read_tokens),
    cacheWriteTokens: nullableNumber(row.cache_write_tokens),
    reasoningTokens: nullableNumber(row.reasoning_tokens),
    durationMs: nullableNumber(row.duration_ms),
    firstTokenMs: nullableNumber(row.first_token_ms),
    toolCallCount: nullableNumber(row.tool_call_count),
    fallbackKind: strOrNull(row.fallback_kind) as CompanionModelFallbackKind | null,
    errorCode: strOrNull(row.error_code) as CompanionAttemptReasonCode | null,
    version: Number(row.version),
  };
}

function routeMatches(row: Row, route: CompanionAttemptRouteMeta): boolean {
  const storedFallback = strOrNull(row.route_fallback_kind);
  const wantedFallback = route.fallbackKind ?? null;
  return strOrNull(row.route_engine) === route.engine
    && strOrNull(row.route_provider) === route.providerRoute
    && strOrNull(row.route_model) === route.modelRef
    && storedFallback === wantedFallback;
}

interface MergeResult<T> {
  readonly value: T;
  readonly changed: boolean;
}

function mergeNullableScalar<T extends string | number>(
  existing: T | null,
  incoming: T | null | undefined,
  label: string,
  conflictError: (message: string) => never,
): MergeResult<T | null> {
  if (incoming === undefined) return { value: existing, changed: false };
  if (existing === null) {
    if (incoming === null) return { value: null, changed: false };
    return { value: incoming, changed: true };
  }
  if (incoming === null || existing !== incoming) {
    conflictError(`模型账本字段 ${label} 与已记录值冲突`);
  }
  return { value: existing, changed: false };
}

/** Parse a timer increment from a known canonical timestamp without ever overflowing. */
function elapsedMs(startIso: string, endIso: string): number {
  const ms = Date.parse(endIso) - Date.parse(startIso);
  if (!Number.isFinite(ms) || ms < 0 || !Number.isSafeInteger(ms)) invalid("时间区间无效");
  return ms;
}

export class CompanionAttemptStore {
  private readonly db: SqlDatabase;
  private readonly ownerId: string;
  private readonly now: () => string;
  private readonly newId: () => string;

  constructor(db: SqlDatabase, options: CompanionAttemptStoreOptions) {
    if (!options || typeof options !== "object") invalid("CompanionAttemptStore options 缺失");
    if (options.now !== undefined && typeof options.now !== "function") invalid("now 必须为函数");
    if (options.newId !== undefined && typeof options.newId !== "function") invalid("newId 必须为函数");
    this.db = db;
    this.ownerId = canonicalId(options.ownerId, COMPANION_ATTEMPT_LIMITS.maxOwnerIdLength, "ownerId");
    this.now = options.now ?? nowIso;
    this.newId = options.newId ?? (() => `att_${generateUlid()}`);
    ensureMigrations(this.db, "control");
  }

  private wrapWrite<T>(work: () => T): DomainResult<T> {
    try {
      return okResult(work());
    } catch (error) {
      if (error instanceof CompanionAttemptError) return errResult(error.code, error.message, error.detail);
      const raw = error instanceof Error ? error.message : "";
      if (/UNIQUE constraint failed/i.test(raw)) {
        return errResult("ATTEMPT_CONFLICT", "尝试或模型账本违反唯一约束");
      }
      return errResult("ATTEMPT_STORAGE_FAILED", "Companion 尝试账本存储失败");
    }
  }

  private clockNow(): ParsedIso {
    return parseIso(this.now(), "clock.now");
  }

  private parseNow(value: unknown): ParsedIso {
    return value === undefined ? this.clockNow() : parseIso(value, "now");
  }

  private getRow(id: string): Row | undefined {
    return this.db.prepare(
      "SELECT * FROM sf_companion_attempts WHERE id=? AND owner_id=?",
    ).get(id, this.ownerId);
  }

  private requireRow(id: string): Row {
    const row = this.getRow(id);
    if (!row) notFound();
    return row;
  }

  private getRunRow(attemptId: string): Row | undefined {
    return this.db.prepare(
      "SELECT * FROM sf_companion_model_runs WHERE attempt_id=? AND owner_id=?",
    ).get(attemptId, this.ownerId);
  }

  private requireRunRow(attemptId: string): Row {
    const row = this.getRunRow(attemptId);
    if (!row) conflict("模型账本写入后无法读回");
    return row;
  }

  private ensureNonDecreasingNow(now: ParsedIso, row: Row): void {
    if (now.ms < Date.parse(String(row.updated_at))) {
      invalid("now 不能早于该尝试上一次状态更新时间", { field: "now" });
    }
  }

  // ── Attempt lifecycle ───────────────────────────────────────────────────────────────────

  /**
   * Begin one owner request. Same owner + requestId + payload binding returns the existing row
   * with `created:false`; any binding difference is REQUEST_CONFLICT. The binding comparison is
   * done inside BEGIN IMMEDIATE, so two real connections racing the same request produce one
   * insert and one idempotent replay.
   */
  begin(input: BeginCompanionAttemptInput): DomainResult<BeginCompanionAttemptResult> {
    return this.wrapWrite(() => {
      if (!isPlainRecord(input)) invalid("begin 输入必须为普通对象");
      exactKeys(input, ["ownerId", "requestId", "threadId", "previousMessageId", "surface", "delivery", "inputDigest", "now"], "begin");
      const ownerId = canonicalId(input.ownerId, COMPANION_ATTEMPT_LIMITS.maxOwnerIdLength, "ownerId");
      if (ownerId !== this.ownerId) forbidden("ownerId 与当前受信 owner 不一致");
      const requestId = canonicalId(input.requestId, COMPANION_ATTEMPT_LIMITS.maxRequestIdLength, "requestId");
      const threadId = canonicalId(input.threadId, COMPANION_ATTEMPT_LIMITS.maxThreadIdLength, "threadId");
      const previousMessageId = parseOptionalId(input.previousMessageId, COMPANION_ATTEMPT_LIMITS.maxMessageIdLength, "previousMessageId");
      const surface = parseSurface(input.surface);
      const delivery = parseDelivery(input.delivery);
      if (typeof input.inputDigest !== "string" || !DIGEST.test(input.inputDigest)) {
        invalid("inputDigest 必须为 64 位小写 SHA-256 十六进制摘要", { field: "inputDigest" });
      }
      const inputDigest = input.inputDigest;
      const now = this.parseNow(input.now);

      return inImmediateTx(this.db, () => {
        const existing = this.db.prepare(
          "SELECT * FROM sf_companion_attempts WHERE owner_id=? AND request_id=?",
        ).get(this.ownerId, requestId);
        if (existing) {
          if (!assertClusterBinding(existing, { threadId, previousMessageId, surface, delivery, digest: inputDigest })) {
            throw new CompanionAttemptError("REQUEST_CONFLICT", "requestId 已绑定到不同的请求负载");
          }
          return { attempt: asAttemptView(existing), created: false };
        }
        const id = canonicalId(this.newId(), COMPANION_ATTEMPT_LIMITS.maxIdLength, "attemptId");
        this.db.prepare(
          `INSERT INTO sf_companion_attempts(
             id, owner_id, request_id, thread_id, previous_message_id, surface, delivery, input_digest,
             state, created_at, updated_at, version
           ) VALUES (?,?,?,?,?,?,?,?,'requested',?,?,1)`,
        ).run(
          id, this.ownerId, requestId, threadId, previousMessageId, surface, delivery, inputDigest,
          now.iso, now.iso,
        );
        const created = this.requireRow(id);
        return { attempt: asAttemptView(created), created: true };
      });
    });
  }

  /**
   * Atomically move requested -> sent, writing sentAt, lease and optional safe route metadata.
   * Repeating it on an already sent attempt is idempotent when routeMeta is absent or identical;
   * it never replenishes the lease or rewinds receiving/terminal attempts.
   */
  markSent(attemptId: string, input: MarkCompanionAttemptSentInput = {}): DomainResult<CompanionAttemptView> {
    return this.wrapWrite(() => {
      const id = canonicalId(attemptId, COMPANION_ATTEMPT_LIMITS.maxIdLength, "attemptId");
      if (!isPlainRecord(input)) invalid("markSent 输入必须为普通对象");
      exactKeys(input, ["now", "leaseMs", "routeMeta"], "markSent");
      const leaseMs = parseLeaseMs(input.leaseMs);
      const routeMeta = parseRouteMeta(input.routeMeta);
      const now = this.parseNow(input.now);

      return inImmediateTx(this.db, () => {
        const row = this.requireRow(id);
        if (String(row.state) === "sent") {
          if (routeMeta !== null && !routeMatches(row, routeMeta)) {
            invalidState("尝试已标记 sent，不能更改路由元数据");
          }
          return asAttemptView(row);
        }
        if (String(row.state) !== "requested") {
          invalidState(`状态为 ${String(row.state)} 的尝试不能标记为已发送`);
        }
        this.ensureNonDecreasingNow(now, row);
        const leaseExpiresAt = new Date(now.ms + leaseMs).toISOString();
        if (!DB_TIMESTAMP.test(leaseExpiresAt)) invalid("leaseMs 超出可表示时间范围");
        const result = this.db.prepare(
          `UPDATE sf_companion_attempts
              SET state='sent', sent_at=?, updated_at=?, lease_expires_at=?,
                  route_engine=?, route_provider=?, route_model=?, route_fallback_kind=?,
                  version=version+1
            WHERE id=? AND owner_id=? AND state='requested' AND version=?`,
        ).run(
          now.iso, now.iso, leaseExpiresAt,
          routeMeta?.engine ?? null, routeMeta?.providerRoute ?? null,
          routeMeta?.modelRef ?? null, routeMeta?.fallbackKind ?? null,
          id, this.ownerId, Number(row.version),
        );
        if (Number(result.changes) !== 1) conflict("尝试在状态转换中发生变化，请重试");
        return asAttemptView(this.requireRow(id));
      });
    });
  }

  /** Atomically move sent -> receiving; repeating on receiving is idempotent. Other states fail. */
  markReceiving(attemptId: string, input: MarkCompanionAttemptReceivingInput = {}): DomainResult<CompanionAttemptView> {
    return this.wrapWrite(() => {
      const id = canonicalId(attemptId, COMPANION_ATTEMPT_LIMITS.maxIdLength, "attemptId");
      if (!isPlainRecord(input)) invalid("markReceiving 输入必须为普通对象");
      exactKeys(input, ["now"], "markReceiving");
      const now = this.parseNow(input.now);

      return inImmediateTx(this.db, () => {
        const row = this.requireRow(id);
        if (String(row.state) === "receiving") return asAttemptView(row);
        if (String(row.state) !== "sent") {
          invalidState(`状态为 ${String(row.state)} 的尝试不能标记为接收中`);
        }
        this.ensureNonDecreasingNow(now, row);
        const result = this.db.prepare(
          `UPDATE sf_companion_attempts
              SET state='receiving', updated_at=?, version=version+1
            WHERE id=? AND owner_id=? AND state='sent' AND version=?`,
        ).run(now.iso, id, this.ownerId, Number(row.version));
        if (Number(result.changes) !== 1) conflict("尝试在状态转换中发生变化，请重试");
        return asAttemptView(this.requireRow(id));
      });
    });
  }

  /**
   * Atomically move sent/receiving -> final. The assistant message id and turn id are required;
   * partial success evidence is not enough. Repeating final with identical public parameters is
   * idempotent; any different parameter or any other terminal state is INVALID_STATE. When usage
   * is supplied, the model-run row is inserted/merged in this same transaction (a conflict rolls
   * the whole finalize back).
   */
  finalize(attemptId: string, input: FinalizeCompanionAttemptInput): DomainResult<CompanionAttemptView> {
    return this.wrapWrite(() => {
      const id = canonicalId(attemptId, COMPANION_ATTEMPT_LIMITS.maxIdLength, "attemptId");
      if (!isPlainRecord(input)) invalid("finalize 输入必须为普通对象");
      exactKeys(input, ["assistantMessageId", "turnId", "finishKind", "usage", "now"], "finalize");
      const assistantMessageId = canonicalId(input.assistantMessageId, COMPANION_ATTEMPT_LIMITS.maxMessageIdLength, "assistantMessageId");
      const turnId = canonicalId(input.turnId, COMPANION_ATTEMPT_LIMITS.maxTurnIdLength, "turnId");
      const finishKind = parseFinishKind(input.finishKind);
      const usage = input.usage === undefined ? undefined : parseUsage(input.usage);
      const now = this.parseNow(input.now);

      return inImmediateTx(this.db, () => {
        const row = this.requireRow(id);
        const state = String(row.state);
        if (state === "final") {
          if (
            String(row.assistant_message_id) !== assistantMessageId
            || String(row.turn_id) !== turnId
            || String(row.finish_kind) !== finishKind
          ) {
            invalidState("final 尝试不可修改其 message/turn/finishKind");
          }
          if (usage !== undefined) {
            this.mergeRunOnFinalize(row, finishKind, usage, now, false);
          }
          return asAttemptView(row);
        }
        if (state !== "sent" && state !== "receiving") {
          invalidState(`状态为 ${state} 的尝试不能 finalize`);
        }
        this.ensureNonDecreasingNow(now, row);
        try {
          const result = this.db.prepare(
            `UPDATE sf_companion_attempts
                SET state='final', updated_at=?, finished_at=?, lease_expires_at=NULL,
                    assistant_message_id=?, turn_id=?, finish_kind=?, error_code=NULL,
                    version=version+1
              WHERE id=? AND owner_id=? AND state IN ('sent','receiving') AND version=?`,
          ).run(
            now.iso, now.iso, assistantMessageId, turnId, finishKind,
            id, this.ownerId, Number(row.version),
          );
          if (Number(result.changes) !== 1) conflict("尝试在 finalize 过程中发生变化，请重试");
        } catch (error) {
          const raw = error instanceof Error ? error.message : "";
          if (/UNIQUE constraint failed/i.test(raw)) {
            throw new CompanionAttemptError("ATTEMPT_CONFLICT", "assistantMessageId 或 turnId 已绑定到其他尝试");
          }
          throw error;
        }
        const finalRow = this.requireRow(id);
        if (usage !== undefined) this.mergeRunOnFinalize(finalRow, finishKind, usage, now, true);
        return asAttemptView(this.requireRow(id));
      });
    });
  }

  /** Explicit owner cancellation from requested/sent/receiving -> cancelled. */
  cancel(attemptId: string, input: CompanionAttemptReasonInput): DomainResult<CompanionAttemptView> {
    return this.finishWithReason(attemptId, input, "cancelled", ["requested", "sent", "receiving"]);
  }

  /** Explicit interruption (for example after a partial assistant save) -> interrupted. */
  interrupt(attemptId: string, input: CompanionAttemptReasonInput): DomainResult<CompanionAttemptView> {
    return this.finishWithReason(attemptId, input, "interrupted", ["requested", "sent", "receiving"]);
  }

  /**
   * Mark a sent/receiving attempt unknown. A never-sent requested attempt is not allowed here;
   * stale requested attempts become failed via recoverStale instead. Repeating the same terminal
   * state + reason is idempotent; a different reason or any other terminal state conflicts.
   */
  markUnknown(attemptId: string, input: CompanionAttemptReasonInput): DomainResult<CompanionAttemptView> {
    return this.finishWithReason(attemptId, input, "unknown", ["sent", "receiving"]);
  }

  private finishWithReason(
    attemptId: string,
    input: CompanionAttemptReasonInput,
    target: "cancelled" | "interrupted" | "unknown",
    allowedFrom: readonly CompanionAttemptState[],
  ): DomainResult<CompanionAttemptView> {
    return this.wrapWrite(() => {
      const id = canonicalId(attemptId, COMPANION_ATTEMPT_LIMITS.maxIdLength, "attemptId");
      if (!isPlainRecord(input)) invalid(`${target} 输入必须为普通对象`);
      exactKeys(input, ["reasonCode", "now"], "reason");
      const reasonCode = parseReasonCode(input.reasonCode);
      const now = this.parseNow(input.now);

      return inImmediateTx(this.db, () => {
        const row = this.requireRow(id);
        const state = String(row.state);
        if (state === target) {
          if (strOrNull(row.error_code) !== reasonCode) {
            invalidState("同一终态不能修改 reasonCode");
          }
          return asAttemptView(row);
        }
        if (TERMINAL_STATES.has(state)) {
          invalidState(`终态 ${state} 不可修改`);
        }
        if (!allowedFrom.includes(state as CompanionAttemptState)) {
          invalidState(`状态 ${state} 不能转为 ${target}`);
        }
        this.ensureNonDecreasingNow(now, row);
        const result = this.db.prepare(
          `UPDATE sf_companion_attempts
              SET state=?, updated_at=?, finished_at=?, lease_expires_at=NULL, error_code=?,
                  version=version+1
            WHERE id=? AND owner_id=? AND state=? AND version=?`,
        ).run(target, now.iso, now.iso, reasonCode, id, this.ownerId, state, Number(row.version));
        if (Number(result.changes) !== 1) conflict("尝试在状态转换中发生变化，请重试");
        return asAttemptView(this.requireRow(id));
      });
    });
  }

  /**
   * Scan this owner's stale non-terminal attempts in one transaction and conditionally recover
   * them: stale requested -> failed(requested_expired); stale sent/receiving -> unknown(lease_expired).
   * Staleness is age since created/sent OR an expired lease for sent/receiving. This method never
   * retries, resends, allocates ids, creates attempts or touches a ModelRun; a repeated call is
   * idempotent and returns an empty recovered list.
   */
  recoverStale(input: RecoverStaleCompanionAttemptsInput): DomainResult<RecoverStaleCompanionAttemptsResult> {
    return this.wrapWrite(() => {
      if (!isPlainRecord(input)) invalid("recoverStale 输入必须为普通对象");
      exactKeys(input, ["now", "requestedStaleMs", "sentStaleMs"], "recoverStale");
      if (input.now === undefined) invalid("recoverStale.now 必填", { field: "now" });
      const now = parseIso(input.now, "now");
      const requestedStaleMs = parseStaleMs(input.requestedStaleMs, COMPANION_ATTEMPT_LIMITS.defaultRequestedStaleMs, "requestedStaleMs");
      const sentStaleMs = parseStaleMs(input.sentStaleMs, COMPANION_ATTEMPT_LIMITS.defaultSentStaleMs, "sentStaleMs");
      const requestedCutoff = now.ms - requestedStaleMs;
      const sentCutoff = now.ms - sentStaleMs;

      return inImmediateTx(this.db, () => {
        const rows = this.db.prepare(
          `SELECT * FROM sf_companion_attempts
            WHERE owner_id=? AND state IN ('requested','sent','receiving')
            ORDER BY created_at ASC, id ASC`,
        ).all(this.ownerId);
        const recovered: CompanionAttemptRecovery[] = [];
        for (const row of rows) {
          const previousState = String(row.state) as CompanionAttemptRecovery["previousState"];
          if (now.ms < Date.parse(String(row.updated_at))) continue;
          let target: "failed" | "unknown" | null = null;
          let errorCode: "requested_expired" | "lease_expired" | null = null;
          if (previousState === "requested") {
            if (Date.parse(String(row.created_at)) <= requestedCutoff) {
              target = "failed";
              errorCode = "requested_expired";
            }
          } else {
            const leaseExpiresAt = strOrNull(row.lease_expires_at);
            const leaseExpired = leaseExpiresAt !== null && Date.parse(leaseExpiresAt) <= now.ms;
            const sentAt = strOrNull(row.sent_at);
            const sentTooOld = sentAt !== null && Date.parse(sentAt) <= sentCutoff;
            if (leaseExpired || sentTooOld) {
              target = "unknown";
              errorCode = "lease_expired";
            }
          }
          if (target === null || errorCode === null) continue;
          const id = String(row.id);
          const result = this.db.prepare(
            `UPDATE sf_companion_attempts
                SET state=?, updated_at=?, finished_at=?, lease_expires_at=NULL, error_code=?,
                    version=version+1
              WHERE id=? AND owner_id=? AND state=? AND version=?`,
          ).run(target, now.iso, now.iso, errorCode, id, this.ownerId, previousState, Number(row.version));
          if (Number(result.changes) !== 1) conflict("恢复过期尝试时发生并发冲突");
          recovered.push({ attemptId: id, previousState, state: target, errorCode });
        }
        return { recovered, recoveredIds: recovered.map((entry) => entry.attemptId) };
      });
    });
  }

  /**
   * Explicit caller-only retry of one owned `unknown` attempt. Creates a fresh requested attempt
   * inheriting the exact thread/previous/surface/delivery/digest binding and setting parent id.
   * The old attempt is never modified or reused. Same newRequestId + same old parent is idempotent;
   * same newRequestId with another parent conflicts. Interrupted/other states are not retryable.
   */
  explicitRetry(unknownAttemptId: string, input: ExplicitRetryCompanionAttemptInput): DomainResult<CompanionAttemptView> {
    return this.wrapWrite(() => {
      const oldId = canonicalId(unknownAttemptId, COMPANION_ATTEMPT_LIMITS.maxIdLength, "unknownAttemptId");
      if (!isPlainRecord(input)) invalid("explicitRetry 输入必须为普通对象");
      exactKeys(input, ["ownerId", "newRequestId", "now"], "explicitRetry");
      const ownerId = canonicalId(input.ownerId, COMPANION_ATTEMPT_LIMITS.maxOwnerIdLength, "ownerId");
      if (ownerId !== this.ownerId) forbidden("ownerId 与当前受信 owner 不一致");
      const newRequestId = canonicalId(input.newRequestId, COMPANION_ATTEMPT_LIMITS.maxRequestIdLength, "newRequestId");
      const now = this.parseNow(input.now);

      return inImmediateTx(this.db, () => {
        const old = this.requireRow(oldId);
        const existing = this.db.prepare(
          "SELECT * FROM sf_companion_attempts WHERE owner_id=? AND request_id=?",
        ).get(this.ownerId, newRequestId);
        if (existing) {
          if (strOrNull(existing.parent_attempt_id) !== oldId) {
            throw new CompanionAttemptError("REQUEST_CONFLICT", "newRequestId 已绑定到另一个已存在请求");
          }
          return asAttemptView(existing);
        }
        if (String(old.state) !== "unknown") {
          invalidState("只有 unknown 尝试允许显式重试，其余状态不可自动或手动复用");
        }
        this.ensureNonDecreasingNow(now, old);
        const id = canonicalId(this.newId(), COMPANION_ATTEMPT_LIMITS.maxIdLength, "attemptId");
        this.db.prepare(
          `INSERT INTO sf_companion_attempts(
             id, owner_id, request_id, thread_id, previous_message_id, surface, delivery, input_digest,
             state, created_at, updated_at, parent_attempt_id, version
           ) VALUES (?,?,?,?,?,?,?,?,'requested',?,?,?,1)`,
        ).run(
          id, this.ownerId, newRequestId, String(old.thread_id), strOrNull(old.previous_message_id),
          String(old.surface), strOrNull(old.delivery), String(old.input_digest),
          now.iso, now.iso, oldId,
        );
        return asAttemptView(this.requireRow(id));
      });
    });
  }

  // ── Model-run accounting ────────────────────────────────────────────────────────────────

  /**
   * Insert or idempotently enrich one attempt's model-run row. Only an attempt with sentAt may
   * have a run; this method works both before and after finalize and never changes attempt state.
   * A missing/null token counter is stored as NULL; real 0 stays 0. Replaying the same payload is
   * a no-op; a different non-null value for an already recorded field is MODEL_RUN_CONFLICT.
   * Null route fields on a finalize-created partial row may be filled once by this call.
   */
  recordModelRun(input: RecordCompanionModelRunInput): DomainResult<CompanionModelRunView> {
    return this.wrapWrite(() => {
      if (!isPlainRecord(input)) invalid("recordModelRun 输入必须为普通对象");
      exactKeys(input, [
        "attemptId", "engine", "providerRoute", "modelRef", "startedAt", "endedAt", "firstTokenAt",
        "finishKind", "inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens",
        "reasoningTokens", "durationMs", "firstTokenMs", "toolCallCount", "fallbackKind", "errorCode", "now",
      ], "recordModelRun");
      const attemptId = canonicalId(input.attemptId, COMPANION_ATTEMPT_LIMITS.maxIdLength, "attemptId");
      const engine = parseEngine(input.engine);
      const providerRoute = textValue(input.providerRoute, COMPANION_ATTEMPT_LIMITS.maxRouteFieldLength, "providerRoute");
      const modelRef = textValue(input.modelRef, COMPANION_ATTEMPT_LIMITS.maxRouteFieldLength, "modelRef");
      const startedAt = input.startedAt === undefined ? undefined : parseIso(input.startedAt, "startedAt");
      const endedAt = input.endedAt === undefined ? undefined : parseIso(input.endedAt, "endedAt");
      let firstTokenAt: ParsedIso | null | undefined;
      if (input.firstTokenAt === undefined) firstTokenAt = undefined;
      else if (input.firstTokenAt === null) firstTokenAt = null;
      else firstTokenAt = parseIso(input.firstTokenAt, "firstTokenAt");
      const finishKind = input.finishKind === undefined ? undefined : parseFinishKind(input.finishKind);
      const tokens: Partial<Record<TokenField, number | null | undefined>> = {
        inputTokens: parseMetric(input.inputTokens, "inputTokens"),
        outputTokens: parseMetric(input.outputTokens, "outputTokens"),
        cacheReadTokens: parseMetric(input.cacheReadTokens, "cacheReadTokens"),
        cacheWriteTokens: parseMetric(input.cacheWriteTokens, "cacheWriteTokens"),
        reasoningTokens: parseMetric(input.reasoningTokens, "reasoningTokens"),
      };
      const durationMs = parseMetric(input.durationMs, "durationMs");
      const firstTokenMs = parseMetric(input.firstTokenMs, "firstTokenMs");
      const toolCallCount = parseMetric(input.toolCallCount, "toolCallCount");
      let fallbackKind: CompanionModelFallbackKind | null | undefined;
      if (input.fallbackKind === undefined) fallbackKind = undefined;
      else if (input.fallbackKind === null) fallbackKind = null;
      else fallbackKind = parseFallbackKind(input.fallbackKind);
      let errorCode: CompanionAttemptReasonCode | null | undefined;
      if (input.errorCode === undefined) errorCode = undefined;
      else if (input.errorCode === null) errorCode = null;
      else errorCode = parseReasonCode(input.errorCode);
      const now = this.parseNow(input.now);

      if (firstTokenAt === null && firstTokenMs !== undefined && firstTokenMs !== null) {
        invalid("firstTokenMs 需要非空 firstTokenAt", { field: "firstTokenMs" });
      }
      if (firstTokenAt === undefined && firstTokenMs !== undefined && firstTokenMs !== null) {
        invalid("firstTokenMs 需要非空 firstTokenAt", { field: "firstTokenMs" });
      }

      return inImmediateTx(this.db, () => {
        const attempt = this.requireRow(attemptId);
        if (attempt.sent_at === null || attempt.sent_at === undefined) {
          invalidState("只有已发送的尝试可以记录模型账本");
        }
        // Safe route metadata recorded at markSent, when present, is authoritative.
        if (attempt.route_engine !== null && attempt.route_engine !== undefined) {
          if (
            String(attempt.route_engine) !== engine
            || String(attempt.route_provider) !== providerRoute
            || String(attempt.route_model) !== modelRef
          ) {
            modelRunConflict("模型账本路由与尝试已记录的 routeMeta 不一致");
          }
        }
        const attemptFallback = strOrNull(attempt.route_fallback_kind) as CompanionModelFallbackKind | null;
        if (attemptFallback !== null && fallbackKind !== undefined && fallbackKind !== attemptFallback) {
          modelRunConflict("模型账本 fallbackKind 与尝试已记录的 routeMeta 不一致");
        }

        const existing = this.getRunRow(attemptId);
        if (!existing) {
          const started = startedAt ?? parseIso(String(attempt.sent_at), "attempt.sentAt");
          const ended = endedAt ?? now;
          if (ended.ms < started.ms) invalid("endedAt 不能早于 startedAt", { field: "endedAt" });
          if (firstTokenAt !== null && firstTokenAt !== undefined) {
            if (firstTokenAt.ms < started.ms || firstTokenAt.ms > ended.ms) {
              invalid("firstTokenAt 必须位于 startedAt 与 endedAt 之间", { field: "firstTokenAt" });
            }
          }
          let effectiveFinish = finishKind;
          if (effectiveFinish === undefined) {
            const attemptFinish = strOrNull(attempt.finish_kind);
            if (attemptFinish === null) invalid("finishKind 必填，或尝试已 final", { field: "finishKind" });
            effectiveFinish = parseFinishKind(attemptFinish);
          }
          const effectiveFallback = fallbackKind === undefined ? attemptFallback : fallbackKind;
          const effectiveDuration = durationMs === undefined ? ended.ms - started.ms : durationMs;
          let effectiveFirstTokenMs: number | null;
          if (firstTokenAt === null || firstTokenAt === undefined) {
            effectiveFirstTokenMs = firstTokenMs === undefined ? null : firstTokenMs;
          } else {
            effectiveFirstTokenMs = firstTokenMs === undefined ? firstTokenAt.ms - started.ms : firstTokenMs;
          }
          this.db.prepare(
            `INSERT INTO sf_companion_model_runs(
               attempt_id, owner_id, engine, provider_route, model_ref, started_at, ended_at, first_token_at,
               finish_kind, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens,
               duration_ms, first_token_ms, tool_call_count, fallback_kind, error_code, version
             ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1)`,
          ).run(
            attemptId, this.ownerId, engine, providerRoute, modelRef, started.iso, ended.iso,
            firstTokenAt?.iso ?? null, effectiveFinish,
            tokens.inputTokens ?? null, tokens.outputTokens ?? null, tokens.cacheReadTokens ?? null,
            tokens.cacheWriteTokens ?? null, tokens.reasoningTokens ?? null,
            effectiveDuration, effectiveFirstTokenMs, toolCallCount ?? null,
            effectiveFallback, errorCode ?? null,
          );
          return asModelRunView(this.requireRunRow(attemptId));
        }

        const patch: Record<string, unknown> = {};
        let changed = false;
        const setChange = (column: string, value: unknown): void => {
          patch[column] = value;
          changed = true;
        };

        // Route fields: nullable only on a finalize-created partial row; fill once, then immutable.
        for (const [column, incoming, label] of [
          ["engine", engine, "engine"],
          ["provider_route", providerRoute, "providerRoute"],
          ["model_ref", modelRef, "modelRef"],
        ] as const) {
          const current = strOrNull(existing[column]);
          if (current === null) setChange(column, incoming);
          else if (current !== incoming) modelRunConflict(`模型账本字段 ${label} 与已记录值冲突`);
        }
        if (startedAt !== undefined) {
          if (String(existing.started_at) !== startedAt.iso) modelRunConflict("模型账本字段 startedAt 与已记录值冲突");
        }
        if (endedAt !== undefined) {
          if (String(existing.ended_at) !== endedAt.iso) modelRunConflict("模型账本字段 endedAt 与已记录值冲突");
        }

        const existingFirstTokenAt = strOrNull(existing.first_token_at);
        let nextFirstTokenAt = existingFirstTokenAt;
        if (firstTokenAt !== undefined) {
          if (firstTokenAt === null) {
            if (existingFirstTokenAt !== null) modelRunConflict("模型账本字段 firstTokenAt 与已记录值冲突");
          } else if (existingFirstTokenAt === null) {
            nextFirstTokenAt = firstTokenAt.iso;
            setChange("first_token_at", firstTokenAt.iso);
          } else if (existingFirstTokenAt !== firstTokenAt.iso) {
            modelRunConflict("模型账本字段 firstTokenAt 与已记录值冲突");
          }
        }

        if (finishKind !== undefined && String(existing.finish_kind) !== finishKind) {
          modelRunConflict("模型账本字段 finishKind 与已记录值冲突");
        }

        const tokenColumns: Readonly<Record<TokenField, string>> = {
          inputTokens: "input_tokens",
          outputTokens: "output_tokens",
          cacheReadTokens: "cache_read_tokens",
          cacheWriteTokens: "cache_write_tokens",
          reasoningTokens: "reasoning_tokens",
        };
        for (const key of TOKEN_FIELDS) {
          const merged = mergeNullableScalar(
            nullableNumber(existing[tokenColumns[key]]), tokens[key], key, modelRunConflict,
          );
          if (merged.changed) setChange(tokenColumns[key], merged.value);
        }
        for (const [column, incoming, label] of [
          ["duration_ms", durationMs, "durationMs"],
          ["tool_call_count", toolCallCount, "toolCallCount"],
        ] as const) {
          const merged = mergeNullableScalar(nullableNumber(existing[column]), incoming, label, modelRunConflict);
          if (merged.changed) setChange(column, merged.value);
        }
        for (const [column, incoming, label] of [
          ["fallback_kind", fallbackKind, "fallbackKind"],
          ["error_code", errorCode, "errorCode"],
        ] as const) {
          const current = strOrNull(existing[column]);
          const merged = mergeNullableScalar(current, incoming, label, modelRunConflict);
          if (merged.changed) setChange(column, merged.value);
        }

        // firstTokenMs may be computed once firstTokenAt/startedAt are both known.
        let effectiveFirstTokenMs = nullableNumber(existing.first_token_ms);
        if (firstTokenMs !== undefined) {
          const merged = mergeNullableScalar(
            effectiveFirstTokenMs, firstTokenMs, "firstTokenMs", modelRunConflict,
          );
          effectiveFirstTokenMs = merged.value;
          if (merged.changed) setChange("first_token_ms", merged.value);
        } else if (effectiveFirstTokenMs === null && nextFirstTokenAt !== null) {
          const startedIso = startedAt?.iso ?? String(existing.started_at);
          const computed = elapsedMs(startedIso, nextFirstTokenAt);
          effectiveFirstTokenMs = computed;
          setChange("first_token_ms", computed);
        }

        // Validate the resulting timing window, including any newly filled first-token time.
        const finalStartedIso = startedAt?.iso ?? String(existing.started_at);
        const finalEndedIso = endedAt?.iso ?? String(existing.ended_at);
        if (Date.parse(finalEndedIso) < Date.parse(finalStartedIso)) {
          invalid("endedAt 不能早于 startedAt", { field: "endedAt" });
        }
        if (nextFirstTokenAt !== null) {
          if (
            Date.parse(nextFirstTokenAt) < Date.parse(finalStartedIso)
            || Date.parse(nextFirstTokenAt) > Date.parse(finalEndedIso)
          ) {
            invalid("firstTokenAt 必须位于 startedAt 与 endedAt 之间", { field: "firstTokenAt" });
          }
        }

        if (!changed) return asModelRunView(existing);
        patch.version = Number(existing.version) + 1;
        const columns = Object.keys(patch);
        const assignments = columns.map((column) => `${column}=?`).join(", ");
        const result = this.db.prepare(
          `UPDATE sf_companion_model_runs SET ${assignments}
            WHERE attempt_id=? AND owner_id=? AND version=?`,
        ).run(
          ...columns.map((column) => patch[column]),
          attemptId, this.ownerId, Number(existing.version),
        );
        if (Number(result.changes) !== 1) modelRunConflict("模型账本在更新过程中发生变化，请重试");
        return asModelRunView(this.requireRunRow(attemptId));
      });
    });
  }

  /**
   * Finalize(usage) and recordModelRun share one row. This helper inserts a partial row when the
   * attempt had no ledger yet (NULL route fields allowed until recordModelRun enriches them), or
   * validates/fills missing token values on an already-recorded run. Any conflicting non-null
   * finish/token value throws MODEL_RUN_CONFLICT inside the finalize transaction.
   */
  private mergeRunOnFinalize(
    attemptRow: Row,
    finishKind: CompanionAttemptFinishKind,
    usage: CompanionAttemptUsage,
    now: ParsedIso,
    allowCreate: boolean,
  ): void {
    const attemptId = String(attemptRow.id);
    const existing = this.getRunRow(attemptId);
    if (!existing) {
      if (!allowCreate) {
        // Only reachable on an already-final replay whose first finalize had no usage row.
        throw invalidState("final 已存在但没有模型账本，不能由重复 finalize 新建");
      }
      const sentAt = strOrNull(attemptRow.sent_at);
      if (sentAt === null) invalidState("尝试缺少 sentAt，不能写入模型账本");
      const sentParsed = parseIso(sentAt, "attempt.sentAt");
      if (now.ms < sentParsed.ms) invalid("now 不能早于 sentAt", { field: "now" });
      this.db.prepare(
        `INSERT INTO sf_companion_model_runs(
           attempt_id, owner_id, engine, provider_route, model_ref, started_at, ended_at, first_token_at,
           finish_kind, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens,
           duration_ms, first_token_ms, tool_call_count, fallback_kind, error_code, version
         ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1)`,
      ).run(
        attemptId, this.ownerId,
        strOrNull(attemptRow.route_engine), strOrNull(attemptRow.route_provider), strOrNull(attemptRow.route_model),
        sentParsed.iso, now.iso, null, finishKind,
        usage.inputTokens ?? null, usage.outputTokens ?? null, usage.cacheReadTokens ?? null,
        usage.cacheWriteTokens ?? null, usage.reasoningTokens ?? null,
        now.ms - sentParsed.ms, null, null, strOrNull(attemptRow.route_fallback_kind), null,
      );
      return;
    }
    if (String(existing.finish_kind) !== finishKind) {
      modelRunConflict("模型账本 finishKind 与 finalize 参数冲突");
    }
    const tokenColumns: Readonly<Record<TokenField, string>> = {
      inputTokens: "input_tokens",
      outputTokens: "output_tokens",
      cacheReadTokens: "cache_read_tokens",
      cacheWriteTokens: "cache_write_tokens",
      reasoningTokens: "reasoning_tokens",
    };
    const patch: Record<string, unknown> = {};
    for (const key of TOKEN_FIELDS) {
      if (!Object.prototype.hasOwnProperty.call(usage, key)) continue;
      const incoming = usage[key] ?? null;
      const current = nullableNumber(existing[tokenColumns[key]]);
      if (current === null) {
        if (incoming !== null) patch[tokenColumns[key]] = incoming;
      } else if (incoming === null || current !== incoming) {
        modelRunConflict(`模型账本字段 ${key} 与 finalize.usage 冲突`);
      }
    }
    if (Object.keys(patch).length === 0) return;
    patch.version = Number(existing.version) + 1;
    const columns = Object.keys(patch);
    const assignments = columns.map((column) => `${column}=?`).join(", ");
    const result = this.db.prepare(
      `UPDATE sf_companion_model_runs SET ${assignments}
        WHERE attempt_id=? AND owner_id=? AND version=?`,
    ).run(
      ...columns.map((column) => patch[column]),
      attemptId, this.ownerId, Number(existing.version),
    );
    if (Number(result.changes) !== 1) modelRunConflict("模型账本在 finalize 过程中发生变化，请重试");
  }

  // ── Read-only projections ───────────────────────────────────────────────────────────────

  /** Safe attempt view by id for this owner, or null. Never exposes inputDigest. */
  get(attemptId: string): CompanionAttemptView | null {
    let id: string;
    try {
      id = canonicalId(attemptId, COMPANION_ATTEMPT_LIMITS.maxIdLength, "attemptId");
    } catch {
      return null;
    }
    const row = this.getRow(id);
    return row ? asAttemptView(row) : null;
  }

  /** Safe attempt view by client request id for this owner, or null. */
  getByRequestId(requestId: string): CompanionAttemptView | null {
    let rid: string;
    try {
      rid = canonicalId(requestId, COMPANION_ATTEMPT_LIMITS.maxRequestIdLength, "requestId");
    } catch {
      return null;
    }
    const row = this.db.prepare(
      "SELECT * FROM sf_companion_attempts WHERE owner_id=? AND request_id=?",
    ).get(this.ownerId, rid);
    return row ? asAttemptView(row) : null;
  }

  /** This owner's attempts, newest first. Safe projections only. */
  list(options: CompanionAttemptListOptions = {}): CompanionAttemptView[] {
    if (!isPlainRecord(options)) invalid("list options 必须为普通对象");
    exactKeys(options, ["state", "threadId", "limit", "offset"], "list options");
    let state: CompanionAttemptState | undefined;
    if (options.state !== undefined) {
      if (typeof options.state !== "string" || !(COMPANION_ATTEMPT_STATES as readonly string[]).includes(options.state)) {
        invalid("state 不是合法的尝试状态", { field: "state" });
      }
      state = options.state as CompanionAttemptState;
    }
    let threadId: string | undefined;
    if (options.threadId !== undefined) {
      threadId = canonicalId(options.threadId, COMPANION_ATTEMPT_LIMITS.maxThreadIdLength, "threadId");
    }
    const limit = options.limit === undefined ? COMPANION_ATTEMPT_LIMITS.defaultPageSize : options.limit;
    const offset = options.offset === undefined ? 0 : options.offset;
    if (
      typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > COMPANION_ATTEMPT_LIMITS.maxPageSize
    ) {
      invalid("limit 必须为 1..500 的整数", { field: "limit" });
    }
    if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) {
      invalid("offset 必须为非负整数", { field: "offset" });
    }
    const clauses = ["owner_id=?"];
    const values: unknown[] = [this.ownerId];
    if (state !== undefined) {
      clauses.push("state=?");
      values.push(state);
    }
    if (threadId !== undefined) {
      clauses.push("thread_id=?");
      values.push(threadId);
    }
    return this.db.prepare(
      `SELECT * FROM sf_companion_attempts WHERE ${clauses.join(" AND ")}
        ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
    ).all(...values, limit, offset).map(asAttemptView);
  }

  /** Model-run accounting view by attempt id for this owner, or null. */
  getModelRun(attemptId: string): CompanionModelRunView | null {
    let id: string;
    try {
      id = canonicalId(attemptId, COMPANION_ATTEMPT_LIMITS.maxIdLength, "attemptId");
    } catch {
      return null;
    }
    const row = this.getRunRow(id);
    return row ? asModelRunView(row) : null;
  }
}
