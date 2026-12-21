/**
 * In-memory, bounded turn-stream broker and cancellation primitive for Companion attempts.
 *
 * Scope: this module is pure memory. It never opens storage, calls a model, starts a timer or logs.
 * It only holds the latest safe, user-visible events of an attempt for reconnect replay (bounded by
 * count, UTF-8 bytes and TTL). The authoritative attempt ledger / TurnStore still decides whether a
 * turn is final or unknown: a STREAM_GAP / STREAM_EXPIRED / STREAM_NOT_FOUND result must be
 * reconciled there and never be answered with a fabricated final event.
 *
 * Visible-layer whitelist only: started, text-delta, tool-status, usage, final, error, cancelled.
 * Reasoning / thinking / raw tool arguments / tool results / provider error text are not events here.
 * Validation is structural and closed-key; the caller remains responsible for never putting control
 * JSON, secrets or reasoning into a text delta or safeSummary. This module never prints raw events.
 */
import {
  COMPANION_ATTEMPT_FINISH_KINDS,
  COMPANION_ATTEMPT_REASON_CODES,
  type CompanionAttemptFinishKind,
  type CompanionAttemptReasonCode,
  type CompanionAttemptUsage,
} from "../domain/companion-attempt.ts";
import {
  COMPANION_THREAD_ID_MAX_CHARS,
  isCompanionThreadId,
  type CompanionProposal,
  type CompanionSource,
} from "../domain/companion.ts";

/** Fixed, closed bounds. Callers can tighten per-session limits but can never widen these. */
export const COMPANION_STREAM_LIMITS = Object.freeze({
  minTtlMs: 1,
  defaultTtlMs: 300_000,
  maxTtlMs: 600_000,
  minMaxEvents: 2,
  defaultMaxEvents: 2_048,
  maxMaxEvents: 8_192,
  minMaxBytes: 256,
  defaultMaxBytes: 262_144,
  maxMaxBytes: 4_194_304,
  maxAttemptIdLength: 128,
  defaultReadMax: 256,
  maxReadMax: 1_024,
  defaultMaxSessions: 1_024,
  maxMaxSessions: 4_096,
  defaultMaxCancelEntries: 1_024,
  maxMaxCancelEntries: 4_096,
  maxDeltaChars: 16_384,
  maxToolNameChars: 64,
  maxSafeSummaryChars: 1_024,
  maxIdChars: 256,
  maxThreadIdChars: COMPANION_THREAD_ID_MAX_CHARS,
  maxSourceKindChars: 32,
  maxSourceIdChars: 256,
  maxSourceTitleChars: 300,
  maxSourceExcerptChars: 8_000,
  maxSignatureChars: 256,
  maxSources: 32,
  maxProposals: 16,
  maxProposalTextChars: 4_000,
  maxProposalDueAtChars: 64,
  maxActionCapabilities: 32,
  maxActionCapabilityIdChars: 256,
  /** Conservative per-event JS object overhead added to the JSON UTF-8 byte count. */
  eventOverheadBytes: 48,
} as const);

export const COMPANION_STREAM_STATES = Object.freeze(["open", "terminal", "expired"] as const);
export type CompanionStreamState = (typeof COMPANION_STREAM_STATES)[number];

export const COMPANION_STREAM_TOOL_STATUSES = Object.freeze(["running", "ok", "denied", "failed"] as const);
export type CompanionStreamToolStatus = (typeof COMPANION_STREAM_TOOL_STATUSES)[number];

export const COMPANION_STREAM_ERROR_PHASES = Object.freeze([
  "before-send",
  "after-send",
  "streaming",
  "finalizing",
] as const);
export type CompanionStreamErrorPhase = (typeof COMPANION_STREAM_ERROR_PHASES)[number];

/**
 * Closed safe error-code vocabulary for the `error` event. Raw provider messages, exception text
 * and stack traces are never valid codes. The attempt reason codes are reused so the terminal
 * event can be correlated with the ledger without translating free-form errors.
 */
export const COMPANION_STREAM_ERROR_EVENT_CODES = Object.freeze([
  ...COMPANION_ATTEMPT_REASON_CODES,
  "model_unavailable",
  "context_invalid",
  "invalid_output",
  "internal_error",
] as const);
export type CompanionStreamErrorEventCode = (typeof COMPANION_STREAM_ERROR_EVENT_CODES)[number];

export const COMPANION_STREAM_EVENT_TYPES = Object.freeze([
  "started",
  "text-delta",
  "tool-status",
  "usage",
  "final",
  "error",
  "cancelled",
] as const);
export type CompanionStreamEventType = (typeof COMPANION_STREAM_EVENT_TYPES)[number];

export interface CompanionStreamStartedEvent {
  readonly type: "started";
}

export interface CompanionStreamTextDeltaEvent {
  readonly type: "text-delta";
  readonly delta: string;
}

export interface CompanionStreamToolStatusEvent {
  readonly type: "tool-status";
  readonly name: string;
  readonly status: CompanionStreamToolStatus;
  readonly safeSummary?: string;
}

export interface CompanionStreamUsageEvent {
  readonly type: "usage";
  readonly usage: CompanionAttemptUsage;
}

/**
 * `sources` and `proposals` reuse the existing safe, user-visible domain projections.
 * `actionCapabilities` are opaque capability IDs (never bearer tokens; `cac1_` values are refused).
 * `usage` is accepted on final as well as via the standalone usage event, matching Annex B.
 * `threadId` is the real Companion thread id of the committed turn (`ct_...`). It is required on
 * every final so a client that started without a thread can discover the thread it was given and
 * advance its cursor; `started`/delta/tool events never carry it. Only the final event has a
 * committed thread to name; error/cancelled terminals carry no threadId.
 */
export interface CompanionStreamFinalEvent {
  readonly type: "final";
  readonly threadId: string;
  readonly assistantMessageId: string;
  readonly turnId: string;
  readonly finishKind: CompanionAttemptFinishKind;
  readonly sources?: readonly CompanionSource[];
  readonly proposals?: readonly CompanionProposal[];
  readonly actionCapabilities?: readonly string[];
  readonly usage?: CompanionAttemptUsage;
}

export interface CompanionStreamErrorEvent {
  readonly type: "error";
  readonly code: CompanionStreamErrorEventCode;
  readonly phase?: CompanionStreamErrorPhase;
}

export interface CompanionStreamCancelledEvent {
  readonly type: "cancelled";
  readonly reasonCode: CompanionAttemptReasonCode;
}

export type CompanionStreamEvent =
  | CompanionStreamStartedEvent
  | CompanionStreamTextDeltaEvent
  | CompanionStreamToolStatusEvent
  | CompanionStreamUsageEvent
  | CompanionStreamFinalEvent
  | CompanionStreamErrorEvent
  | CompanionStreamCancelledEvent;

export type CompanionStreamTerminalEvent =
  | CompanionStreamFinalEvent
  | CompanionStreamErrorEvent
  | CompanionStreamCancelledEvent;

/** A buffered event as delivered to readers/listeners; `seq` is assigned only by the broker. */
export type CompanionStoredStreamEvent = CompanionStreamEvent extends infer Event
  ? Event extends { readonly type: string }
    ? Event & { readonly seq: number }
    : never
  : never;

/** Safe outcome metadata available without returning the terminal event payload. */
export type CompanionStreamTerminalInfo =
  | { readonly type: "final"; readonly seq: number; readonly finishKind: CompanionAttemptFinishKind }
  | {
      readonly type: "error";
      readonly seq: number;
      readonly code: CompanionStreamErrorEventCode;
      readonly phase?: CompanionStreamErrorPhase;
    }
  | { readonly type: "cancelled"; readonly seq: number; readonly reasonCode: CompanionAttemptReasonCode };

export type CompanionStreamErrorCode =
  | "STREAM_INVALID"
  | "STREAM_NOT_FOUND"
  | "STREAM_CONFLICT"
  | "STREAM_EXPIRED"
  | "STREAM_GAP"
  | "STREAM_TERMINAL"
  | "STREAM_INVALID_EVENT"
  | "STREAM_EVENT_TOO_LARGE"
  | "STREAM_CAPACITY"
  | "STREAM_LISTENER_FAILED"
  | "STREAM_SLOW_CONSUMER";

const STREAM_ERROR_MESSAGES: Readonly<Record<CompanionStreamErrorCode, string>> = Object.freeze({
  STREAM_INVALID: "流参数无效。",
  STREAM_NOT_FOUND: "找不到该请求的流会话，请以权威请求记录对账。",
  STREAM_CONFLICT: "该请求已存在参数不同的流会话。",
  STREAM_EXPIRED: "流缓冲已过期，请以权威请求记录对账。",
  STREAM_GAP: "流缓冲已覆盖旧序号，请以权威请求记录对账。",
  STREAM_TERMINAL: "流会话已经终止，不能再写入事件。",
  STREAM_INVALID_EVENT: "流事件不在允许的可见白名单内或字段无效。",
  STREAM_EVENT_TOO_LARGE: "单个流事件超过会话字节上限。",
  STREAM_CAPACITY: "流会话数量已达上限。",
  STREAM_LISTENER_FAILED: "流订阅回调抛出异常，该订阅已被移除。",
  STREAM_SLOW_CONSUMER: "流订阅者落后于有界缓冲，该订阅已被移除。",
});

/** Typed, message-safe stream failure. Raw input, event payloads and listener errors never leak. */
export class CompanionStreamError extends Error {
  readonly code: CompanionStreamErrorCode;

  constructor(code: CompanionStreamErrorCode) {
    super(STREAM_ERROR_MESSAGES[code]);
    this.name = "CompanionStreamError";
    this.code = code;
  }
}

export type CompanionCancellationErrorCode =
  | "CANCEL_INVALID"
  | "CANCEL_NOT_FOUND"
  | "CANCEL_CONFLICT"
  | "CANCEL_CAPACITY";

const CANCELLATION_ERROR_MESSAGES: Readonly<Record<CompanionCancellationErrorCode, string>> = Object.freeze({
  CANCEL_INVALID: "取消参数无效。",
  CANCEL_NOT_FOUND: "找不到该请求的取消原语。",
  CANCEL_CONFLICT: "该请求已注册取消原语。",
  CANCEL_CAPACITY: "取消原语数量已达上限。",
});

export class CompanionCancellationError extends Error {
  readonly code: CompanionCancellationErrorCode;

  constructor(code: CompanionCancellationErrorCode) {
    super(CANCELLATION_ERROR_MESSAGES[code]);
    this.name = "CompanionCancellationError";
    this.code = code;
  }
}

export interface CompanionTurnStreamBrokerOptions {
  /** Injectable millisecond clock for deterministic TTL tests; defaults to Date.now. */
  readonly now?: () => number;
  /** Bound on simultaneously remembered sessions (including expired tombstones until sweep). */
  readonly maxSessions?: number;
}

export interface CompanionStreamOpenOptions {
  readonly attemptId: string;
  readonly ttlMs?: number;
  readonly maxEvents?: number;
  readonly maxBytes?: number;
  /** Explicit start timestamp in ms; defaults to the broker clock at open time. */
  readonly now?: number;
}

export interface CompanionStreamInfo {
  readonly attemptId: string;
  readonly state: CompanionStreamState;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly ttlMs: number;
  readonly maxEvents: number;
  readonly maxBytes: number;
  /** Oldest buffered seq, or 0 when no events are buffered. */
  readonly oldestSeq: number;
  /** Last assigned seq, or 0 before the first event. */
  readonly lastSeq: number;
  /** Highest seq removed by ring eviction (or by expiry teardown). */
  readonly evictedThroughSeq: number;
  readonly bufferedEvents: number;
  readonly bufferedBytes: number;
  readonly subscribers: number;
  readonly terminal: CompanionStreamTerminalInfo | null;
}

export interface CompanionStreamOpenResult {
  readonly created: boolean;
  readonly info: CompanionStreamInfo;
}

export interface CompanionStreamReadOptions {
  /** Page size, default 256, bounded to 1..1024. */
  readonly max?: number;
}

export interface CompanionStreamGap {
  readonly code: "STREAM_GAP";
  readonly oldestSeq: number;
  readonly requestedAfterSeq: number;
}

export interface CompanionStreamReadResult {
  readonly events: readonly CompanionStoredStreamEvent[];
  /** Last returned seq, or the caller's cursor when no event is returned. */
  readonly nextSeq: number;
  readonly terminal: CompanionStreamTerminalInfo | null;
  readonly gap: CompanionStreamGap | null;
}

export type CompanionStreamListener = (event: CompanionStoredStreamEvent) => void;

export interface CompanionStreamSubscribeOptions {
  /**
   * Called at most once if the subscription is removed for a listener exception or for falling
   * behind the bounded ring. Only a typed, fixed-message error is delivered (no raw exception).
   */
  readonly onError?: (error: CompanionStreamError) => void;
}

export type CompanionStreamUnsubscribe = () => void;

const ATTEMPT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SAFE_TOKEN_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/;
const USAGE_KEYS = Object.freeze([
  "inputTokens",
  "outputTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
  "reasoningTokens",
] as const);

type UsageKey = (typeof USAGE_KEYS)[number];

interface StreamSubscriber {
  readonly listener: CompanionStreamListener;
  readonly onError?: (error: CompanionStreamError) => void;
  cursor: number;
  active: boolean;
  draining: boolean;
}

interface MutableStreamSession {
  readonly attemptId: string;
  state: CompanionStreamState;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly ttlMs: number;
  readonly maxEvents: number;
  readonly maxBytes: number;
  readonly events: CompanionStoredStreamEvent[];
  readonly sizes: number[];
  bytes: number;
  lastSeq: number;
  evictedThroughSeq: number;
  started: boolean;
  usageSeen: boolean;
  terminal: CompanionStreamTerminalInfo | null;
  readonly subscribers: Set<StreamSubscriber>;
}

function invalidStream(): CompanionStreamError {
  return new CompanionStreamError("STREAM_INVALID");
}

function invalidEvent(): CompanionStreamError {
  return new CompanionStreamError("STREAM_INVALID_EVENT");
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function assertKeys(
  record: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): void {
  const allowed = new Set<string>(required);
  for (const key of optional) allowed.add(key);
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) throw invalidEvent();
  }
  for (const key of required) {
    if (!(key in record) || record[key] === undefined) throw invalidEvent();
  }
}

function isAttemptId(value: unknown): value is string {
  return typeof value === "string"
    && value.length <= COMPANION_STREAM_LIMITS.maxAttemptIdLength
    && ATTEMPT_ID_PATTERN.test(value);
}

function assertAttemptId(value: unknown): asserts value is string {
  if (!isAttemptId(value)) throw invalidStream();
}

function assertTimestamp(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw invalidStream();
  return value;
}

function boundedInteger(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw invalidStream();
  }
  return value;
}

function hasForbiddenControls(value: string, allowTextWhitespace: boolean): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20) {
      if (allowTextWhitespace && (code === 0x09 || code === 0x0a || code === 0x0d)) continue;
      return true;
    }
    if (code === 0x7f || (code >= 0x80 && code <= 0x9f)) return true;
  }
  return false;
}

function visibleString(value: unknown, maxChars: number, allowTextWhitespace: boolean): string {
  if (typeof value !== "string" || value.length === 0 || value.length > maxChars) throw invalidEvent();
  if (!value.isWellFormed() || hasForbiddenControls(value, allowTextWhitespace)) throw invalidEvent();
  return value;
}

function singleLineString(value: unknown, maxChars: number): string {
  const text = visibleString(value, maxChars, false);
  if (text.trim().length === 0) throw invalidEvent();
  return text;
}

function safeToken(value: unknown, maxChars: number): string {
  const text = singleLineString(value, maxChars);
  if (!SAFE_TOKEN_PATTERN.test(text)) throw invalidEvent();
  return text;
}

function isFinishKind(value: unknown): value is CompanionAttemptFinishKind {
  return typeof value === "string"
    && (COMPANION_ATTEMPT_FINISH_KINDS as readonly string[]).includes(value);
}

function isReasonCode(value: unknown): value is CompanionAttemptReasonCode {
  return typeof value === "string"
    && (COMPANION_ATTEMPT_REASON_CODES as readonly string[]).includes(value);
}

function isErrorEventCode(value: unknown): value is CompanionStreamErrorEventCode {
  return typeof value === "string"
    && (COMPANION_STREAM_ERROR_EVENT_CODES as readonly string[]).includes(value);
}

function isErrorPhase(value: unknown): value is CompanionStreamErrorPhase {
  return typeof value === "string"
    && (COMPANION_STREAM_ERROR_PHASES as readonly string[]).includes(value);
}

function isToolStatus(value: unknown): value is CompanionStreamToolStatus {
  return typeof value === "string"
    && (COMPANION_STREAM_TOOL_STATUSES as readonly string[]).includes(value);
}

function isEventType(value: unknown): value is CompanionStreamEventType {
  return typeof value === "string"
    && (COMPANION_STREAM_EVENT_TYPES as readonly string[]).includes(value);
}

function normalizeUsage(value: unknown): CompanionAttemptUsage {
  if (!isPlainRecord(value)) throw invalidEvent();
  const allowed = new Set<string>(USAGE_KEYS);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw invalidEvent();
  }
  const normalized: Partial<Record<UsageKey, number | null>> = {};
  for (const key of USAGE_KEYS) {
    const raw = value[key];
    if (raw === undefined) continue;
    if (raw === null) {
      normalized[key] = null;
      continue;
    }
    if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 0) throw invalidEvent();
    normalized[key] = raw;
  }
  return Object.freeze(normalized) as CompanionAttemptUsage;
}

function normalizeSources(value: unknown): readonly CompanionSource[] {
  if (!Array.isArray(value) || value.length > COMPANION_STREAM_LIMITS.maxSources) throw invalidEvent();
  const normalized: CompanionSource[] = [];
  for (const item of value) {
    if (!isPlainRecord(item)) throw invalidEvent();
    assertKeys(item, ["kind", "id", "title", "excerpt"], ["signature"]);
    const kind = singleLineString(item.kind, COMPANION_STREAM_LIMITS.maxSourceKindChars);
    const id = singleLineString(item.id, COMPANION_STREAM_LIMITS.maxSourceIdChars);
    const title = visibleString(item.title, COMPANION_STREAM_LIMITS.maxSourceTitleChars, true);
    const excerpt = visibleString(item.excerpt, COMPANION_STREAM_LIMITS.maxSourceExcerptChars, true);
    const signature = item.signature === undefined
      ? undefined
      : singleLineString(item.signature, COMPANION_STREAM_LIMITS.maxSignatureChars);
    const source: { kind: string; id: string; title: string; excerpt: string; signature?: string } = {
      kind, id, title, excerpt,
    };
    if (signature !== undefined) source.signature = signature;
    normalized.push(Object.freeze(source));
  }
  return Object.freeze(normalized);
}

function normalizeProposals(value: unknown): readonly CompanionProposal[] {
  if (!Array.isArray(value) || value.length > COMPANION_STREAM_LIMITS.maxProposals) throw invalidEvent();
  const normalized: CompanionProposal[] = [];
  for (const item of value) {
    if (!isPlainRecord(item)) throw invalidEvent();
    const kind = item.kind;
    if (kind === "theme") {
      assertKeys(item, ["kind", "theme", "text"]);
      if (item.theme !== "dark" && item.theme !== "light" && item.theme !== "auto") throw invalidEvent();
      const text = visibleString(item.text, COMPANION_STREAM_LIMITS.maxProposalTextChars, true);
      normalized.push(Object.freeze({ kind: "theme", theme: item.theme, text }));
      continue;
    }
    if (kind === "quiet") {
      assertKeys(item, ["kind", "quiet", "text"]);
      if (typeof item.quiet !== "boolean") throw invalidEvent();
      const text = visibleString(item.text, COMPANION_STREAM_LIMITS.maxProposalTextChars, true);
      normalized.push(Object.freeze({ kind: "quiet", quiet: item.quiet, text }));
      continue;
    }
    if (kind === "memory" || kind === "commitment" || kind === "reflection") {
      assertKeys(item, ["kind", "text"], ["dueAt"]);
      const text = visibleString(item.text, COMPANION_STREAM_LIMITS.maxProposalTextChars, true);
      const dueAt = item.dueAt === undefined
        ? undefined
        : singleLineString(item.dueAt, COMPANION_STREAM_LIMITS.maxProposalDueAtChars);
      const proposal: { kind: typeof kind; text: string; dueAt?: string } = { kind, text };
      if (dueAt !== undefined) proposal.dueAt = dueAt;
      normalized.push(Object.freeze(proposal));
      continue;
    }
    throw invalidEvent();
  }
  return Object.freeze(normalized);
}

function normalizeActionCapabilities(value: unknown): readonly string[] {
  if (!Array.isArray(value) || value.length > COMPANION_STREAM_LIMITS.maxActionCapabilities) throw invalidEvent();
  const normalized: string[] = [];
  for (const item of value) {
    const id = safeToken(item, COMPANION_STREAM_LIMITS.maxActionCapabilityIdChars);
    // Capability bearer tokens are secrets; only opaque capability ids may appear on the surface.
    if (id.startsWith("cac1_")) throw invalidEvent();
    normalized.push(id);
  }
  return Object.freeze(normalized);
}

function normalizeStreamEvent(
  type: CompanionStreamEventType,
  record: Record<string, unknown>,
): CompanionStreamEvent {
  switch (type) {
    case "started":
      assertKeys(record, ["type"]);
      return Object.freeze({ type: "started" });
    case "text-delta": {
      assertKeys(record, ["type", "delta"]);
      const delta = visibleString(record.delta, COMPANION_STREAM_LIMITS.maxDeltaChars, true);
      return Object.freeze({ type: "text-delta", delta });
    }
    case "tool-status": {
      assertKeys(record, ["type", "name", "status"], ["safeSummary"]);
      const name = safeToken(record.name, COMPANION_STREAM_LIMITS.maxToolNameChars);
      if (!isToolStatus(record.status)) throw invalidEvent();
      const status = record.status;
      const safeSummary = record.safeSummary === undefined
        ? undefined
        : visibleString(record.safeSummary, COMPANION_STREAM_LIMITS.maxSafeSummaryChars, true);
      if (safeSummary === undefined) return Object.freeze({ type: "tool-status", name, status });
      return Object.freeze({ type: "tool-status", name, status, safeSummary });
    }
    case "usage": {
      assertKeys(record, ["type", "usage"]);
      return Object.freeze({ type: "usage", usage: normalizeUsage(record.usage) });
    }
    case "final": {
      assertKeys(
        record,
        ["type", "threadId", "assistantMessageId", "turnId", "finishKind"],
        ["sources", "proposals", "actionCapabilities", "usage"],
      );
      if (!isCompanionThreadId(record.threadId)) throw invalidEvent();
      const threadId = record.threadId;
      const assistantMessageId = singleLineString(record.assistantMessageId, COMPANION_STREAM_LIMITS.maxIdChars);
      const turnId = singleLineString(record.turnId, COMPANION_STREAM_LIMITS.maxIdChars);
      if (!isFinishKind(record.finishKind)) throw invalidEvent();
      const finishKind = record.finishKind;
      const sources = record.sources === undefined ? undefined : normalizeSources(record.sources);
      const proposals = record.proposals === undefined ? undefined : normalizeProposals(record.proposals);
      const actionCapabilities = record.actionCapabilities === undefined
        ? undefined
        : normalizeActionCapabilities(record.actionCapabilities);
      const usage = record.usage === undefined ? undefined : normalizeUsage(record.usage);
      const event: {
        type: "final";
        threadId: string;
        assistantMessageId: string;
        turnId: string;
        finishKind: CompanionAttemptFinishKind;
        sources?: readonly CompanionSource[];
        proposals?: readonly CompanionProposal[];
        actionCapabilities?: readonly string[];
        usage?: CompanionAttemptUsage;
      } = { type: "final", threadId, assistantMessageId, turnId, finishKind };
      if (sources !== undefined) event.sources = sources;
      if (proposals !== undefined) event.proposals = proposals;
      if (actionCapabilities !== undefined) event.actionCapabilities = actionCapabilities;
      if (usage !== undefined) event.usage = usage;
      return Object.freeze(event);
    }
    case "error": {
      assertKeys(record, ["type", "code"], ["phase"]);
      if (!isErrorEventCode(record.code)) throw invalidEvent();
      const code = record.code;
      const phase = record.phase === undefined ? undefined : record.phase;
      if (phase !== undefined && !isErrorPhase(phase)) throw invalidEvent();
      if (phase === undefined) return Object.freeze({ type: "error", code });
      return Object.freeze({ type: "error", code, phase });
    }
    case "cancelled": {
      assertKeys(record, ["type", "reasonCode"]);
      if (!isReasonCode(record.reasonCode)) throw invalidEvent();
      return Object.freeze({ type: "cancelled", reasonCode: record.reasonCode });
    }
  }
}

function terminalInfoFor(event: CompanionStoredStreamEvent): CompanionStreamTerminalInfo {
  switch (event.type) {
    case "final":
      return Object.freeze({ type: "final", seq: event.seq, finishKind: event.finishKind });
    case "error":
      if (event.phase === undefined) return Object.freeze({ type: "error", seq: event.seq, code: event.code });
      return Object.freeze({ type: "error", seq: event.seq, code: event.code, phase: event.phase });
    case "cancelled":
      return Object.freeze({ type: "cancelled", seq: event.seq, reasonCode: event.reasonCode });
    default:
      throw invalidEvent();
  }
}

function isTerminalType(type: CompanionStreamEventType): boolean {
  return type === "final" || type === "error" || type === "cancelled";
}

function eventByteSize(event: CompanionStoredStreamEvent): number {
  const json = JSON.stringify(event);
  return Buffer.byteLength(json, "utf8") + COMPANION_STREAM_LIMITS.eventOverheadBytes;
}

function snapshotInfo(session: MutableStreamSession): CompanionStreamInfo {
  return Object.freeze({
    attemptId: session.attemptId,
    state: session.state,
    createdAt: session.createdAt,
    expiresAt: session.expiresAt,
    ttlMs: session.ttlMs,
    maxEvents: session.maxEvents,
    maxBytes: session.maxBytes,
    oldestSeq: session.events.length > 0 ? session.events[0]!.seq : 0,
    lastSeq: session.lastSeq,
    evictedThroughSeq: session.evictedThroughSeq,
    bufferedEvents: session.events.length,
    bufferedBytes: session.bytes,
    subscribers: session.subscribers.size,
    terminal: session.terminal,
  });
}

function expireSession(session: MutableStreamSession): void {
  session.state = "expired";
  session.events.length = 0;
  session.sizes.length = 0;
  session.bytes = 0;
  session.terminal = null;
  for (const subscriber of session.subscribers) subscriber.active = false;
  session.subscribers.clear();
}

/**
 * Per-attempt bounded ring buffer with ordered replay and live subscriptions.
 *
 * Sequence numbers are assigned by `append` only (never by callers). A full ring evicts the oldest
 * events and records that through `evictedThroughSeq`; a reconnect whose cursor is before the gap
 * receives an explicit STREAM_GAP rather than a silently truncated history. Terminal events are the
 * newest event and therefore always stay buffered until TTL expiry/close.
 */
export class CompanionTurnStreamBroker {
  private readonly sessions = new Map<string, MutableStreamSession>();
  private readonly clock: () => number;
  private readonly maxSessions: number;

  constructor(options: CompanionTurnStreamBrokerOptions = {}) {
    if (!isPlainRecord(options)) throw invalidStream();
    for (const key of Object.keys(options)) {
      if (key !== "now" && key !== "maxSessions") throw invalidStream();
    }
    if (options.now !== undefined && typeof options.now !== "function") throw invalidStream();
    this.clock = (options.now as (() => number) | undefined) ?? Date.now;
    this.maxSessions = boundedInteger(
      options.maxSessions,
      COMPANION_STREAM_LIMITS.defaultMaxSessions,
      1,
      COMPANION_STREAM_LIMITS.maxMaxSessions,
    );
  }

  get size(): number {
    return this.sessions.size;
  }

  private nowMs(): number {
    return assertTimestamp(this.clock());
  }

  private expireIfDue(session: MutableStreamSession, nowMs: number): boolean {
    if (session.state === "expired") return true;
    if (nowMs >= session.expiresAt) {
      expireSession(session);
      return true;
    }
    return false;
  }

  private requireLive(attemptId: string): MutableStreamSession {
    const session = this.sessions.get(attemptId);
    if (!session) throw new CompanionStreamError("STREAM_NOT_FOUND");
    if (this.expireIfDue(session, this.nowMs())) throw new CompanionStreamError("STREAM_EXPIRED");
    return session;
  }

  /** Open one attempt's stream session. Identical replay is idempotent; differing options conflict. */
  open(options: CompanionStreamOpenOptions): CompanionStreamOpenResult {
    if (!isPlainRecord(options)) throw invalidStream();
    for (const key of Object.keys(options)) {
      if (!["attemptId", "ttlMs", "maxEvents", "maxBytes", "now"].includes(key)) throw invalidStream();
    }
    assertAttemptId(options.attemptId);
    const attemptId = options.attemptId;
    const ttlMs = boundedInteger(
      options.ttlMs,
      COMPANION_STREAM_LIMITS.defaultTtlMs,
      COMPANION_STREAM_LIMITS.minTtlMs,
      COMPANION_STREAM_LIMITS.maxTtlMs,
    );
    const maxEvents = boundedInteger(
      options.maxEvents,
      COMPANION_STREAM_LIMITS.defaultMaxEvents,
      COMPANION_STREAM_LIMITS.minMaxEvents,
      COMPANION_STREAM_LIMITS.maxMaxEvents,
    );
    const maxBytes = boundedInteger(
      options.maxBytes,
      COMPANION_STREAM_LIMITS.defaultMaxBytes,
      COMPANION_STREAM_LIMITS.minMaxBytes,
      COMPANION_STREAM_LIMITS.maxMaxBytes,
    );
    const startNow = options.now === undefined ? this.nowMs() : assertTimestamp(options.now);

    const existing = this.sessions.get(attemptId);
    if (existing) {
      if (existing.state === "expired" || this.expireIfDue(existing, this.nowMs())) {
        throw new CompanionStreamError("STREAM_EXPIRED");
      }
      if (
        existing.ttlMs !== ttlMs
        || existing.maxEvents !== maxEvents
        || existing.maxBytes !== maxBytes
      ) {
        throw new CompanionStreamError("STREAM_CONFLICT");
      }
      return Object.freeze({ created: false, info: snapshotInfo(existing) });
    }
    if (this.sessions.size >= this.maxSessions) throw new CompanionStreamError("STREAM_CAPACITY");

    const session: MutableStreamSession = {
      attemptId,
      state: "open",
      createdAt: startNow,
      expiresAt: startNow + ttlMs,
      ttlMs,
      maxEvents,
      maxBytes,
      events: [],
      sizes: [],
      bytes: 0,
      lastSeq: 0,
      evictedThroughSeq: 0,
      started: false,
      usageSeen: false,
      terminal: null,
      subscribers: new Set(),
    };
    this.sessions.set(attemptId, session);
    return Object.freeze({ created: true, info: snapshotInfo(session) });
  }

  /** Safe metadata snapshot; null for unknown ids. A due session is lazily marked expired. */
  info(attemptId: string): CompanionStreamInfo | null {
    assertAttemptId(attemptId);
    const session = this.sessions.get(attemptId);
    if (!session) return null;
    this.expireIfDue(session, this.nowMs());
    return snapshotInfo(session);
  }

  /** Current state for a known attempt, or null when unknown (expired is reported as "expired"). */
  state(attemptId: string): CompanionStreamState | null {
    assertAttemptId(attemptId);
    const session = this.sessions.get(attemptId);
    if (!session) return null;
    this.expireIfDue(session, this.nowMs());
    return session.state;
  }

  /** Append one whitelisted visible event as the single producer. Returns the frozen stored event. */
  append(attemptId: string, event: CompanionStreamEvent): CompanionStoredStreamEvent {
    assertAttemptId(attemptId);
    const session = this.requireLive(attemptId);
    if (session.state === "terminal") throw new CompanionStreamError("STREAM_TERMINAL");
    if (!isPlainRecord(event)) throw invalidEvent();
    const type = event.type;
    if (!isEventType(type)) throw invalidEvent();
    if (!session.started) {
      if (type !== "started") throw invalidEvent();
    } else if (type === "started") {
      throw invalidEvent();
    }
    if (type === "usage" && session.usageSeen) throw invalidEvent();

    const normalized = normalizeStreamEvent(type, event);
    const seq = session.lastSeq + 1;
    const stored = Object.freeze({ seq, ...normalized }) as CompanionStoredStreamEvent;
    const size = eventByteSize(stored);
    if (size > session.maxBytes) throw new CompanionStreamError("STREAM_EVENT_TOO_LARGE");

    session.events.push(stored);
    session.sizes.push(size);
    session.bytes += size;
    session.lastSeq = seq;
    while (
      session.events.length > 1
      && (session.events.length > session.maxEvents || session.bytes > session.maxBytes)
    ) {
      const evicted = session.events.shift()!;
      const evictedSize = session.sizes.shift()!;
      session.bytes -= evictedSize;
      session.evictedThroughSeq = evicted.seq;
    }
    if (type === "started") session.started = true;
    if (type === "usage") session.usageSeen = true;
    if (isTerminalType(type)) {
      session.state = "terminal";
      session.terminal = terminalInfoFor(stored);
    }

    const subscribers = Array.from(session.subscribers);
    for (const subscriber of subscribers) this.pump(session, subscriber);
    return stored;
  }

  /** Read buffered events after `afterSeq` (exclusive) without allocating new sequence numbers. */
  readSince(
    attemptId: string,
    afterSeq: number,
    options: CompanionStreamReadOptions = {},
  ): CompanionStreamReadResult {
    assertAttemptId(attemptId);
    if (typeof afterSeq !== "number" || !Number.isSafeInteger(afterSeq) || afterSeq < 0) throw invalidStream();
    if (!isPlainRecord(options)) throw invalidStream();
    for (const key of Object.keys(options)) {
      if (key !== "max") throw invalidStream();
    }
    const max = boundedInteger(
      options.max,
      COMPANION_STREAM_LIMITS.defaultReadMax,
      1,
      COMPANION_STREAM_LIMITS.maxReadMax,
    );
    const session = this.requireLive(attemptId);
    if (afterSeq > session.lastSeq) throw invalidStream();

    const oldestBoundary = session.events.length > 0 ? session.events[0]!.seq : session.lastSeq + 1;
    if (afterSeq < oldestBoundary - 1) {
      return Object.freeze({
        events: Object.freeze([]),
        nextSeq: afterSeq,
        terminal: session.terminal,
        gap: Object.freeze({ code: "STREAM_GAP" as const, oldestSeq: oldestBoundary, requestedAfterSeq: afterSeq }),
      });
    }
    const startIndex = afterSeq + 1 - oldestBoundary;
    const events = session.events.slice(startIndex, startIndex + max);
    const nextSeq = events.length > 0 ? events[events.length - 1]!.seq : afterSeq;
    return Object.freeze({
      events: Object.freeze(events),
      nextSeq,
      terminal: session.terminal,
      gap: null,
    });
  }

  /**
   * Replay events after `afterSeq` and then receive live events in order, exactly once.
   * Throws STREAM_GAP / STREAM_EXPIRED / STREAM_NOT_FOUND before registering on invalid reconnect.
   * A throwing or slow consumer is removed (with onError when supplied) without affecting others.
   */
  subscribe(
    attemptId: string,
    afterSeq: number,
    listener: CompanionStreamListener,
    options: CompanionStreamSubscribeOptions = {},
  ): CompanionStreamUnsubscribe {
    assertAttemptId(attemptId);
    if (typeof listener !== "function") throw invalidStream();
    if (!isPlainRecord(options)) throw invalidStream();
    for (const key of Object.keys(options)) {
      if (key !== "onError") throw invalidStream();
    }
    if (options.onError !== undefined && typeof options.onError !== "function") throw invalidStream();
    if (typeof afterSeq !== "number" || !Number.isSafeInteger(afterSeq) || afterSeq < 0) throw invalidStream();

    const session = this.requireLive(attemptId);
    if (afterSeq > session.lastSeq) throw invalidStream();
    const oldestBoundary = session.events.length > 0 ? session.events[0]!.seq : session.lastSeq + 1;
    if (afterSeq < oldestBoundary - 1) throw new CompanionStreamError("STREAM_GAP");

    const onError = options.onError as ((error: CompanionStreamError) => void) | undefined;
    const subscriber: StreamSubscriber = {
      listener,
      onError,
      cursor: afterSeq,
      active: true,
      draining: false,
    };
    session.subscribers.add(subscriber);
    this.pump(session, subscriber);
    return () => {
      subscriber.active = false;
      session.subscribers.delete(subscriber);
    };
  }

  /** Immediately expire one session (clears buffers/subscribers); true when it existed. */
  close(attemptId: string): boolean {
    assertAttemptId(attemptId);
    const session = this.sessions.get(attemptId);
    if (!session) return false;
    if (session.state !== "expired") expireSession(session);
    return true;
  }

  /** Remove all expired (and due) sessions, returning the removed attempt ids. */
  sweep(now?: number): string[] {
    const at = now === undefined ? this.nowMs() : assertTimestamp(now);
    const removed: string[] = [];
    for (const [attemptId, session] of this.sessions) {
      if (session.state === "expired" || at >= session.expiresAt) {
        if (session.state !== "expired") expireSession(session);
        removed.push(attemptId);
      }
    }
    for (const attemptId of removed) this.sessions.delete(attemptId);
    return removed;
  }

  private retire(session: MutableStreamSession, subscriber: StreamSubscriber): void {
    subscriber.active = false;
    session.subscribers.delete(subscriber);
  }

  private failSubscriber(
    session: MutableStreamSession,
    subscriber: StreamSubscriber,
    code: "STREAM_LISTENER_FAILED" | "STREAM_SLOW_CONSUMER",
  ): void {
    if (!subscriber.active) return;
    this.retire(session, subscriber);
    const onError = subscriber.onError;
    if (!onError) return;
    try {
      onError(new CompanionStreamError(code));
    } catch {
      /* Error observers must not break the producer or other subscribers. */
    }
  }

  /**
   * Drain one subscriber from its cursor through the shared ring. A per-subscriber queue is not
   * needed: the ring itself is the buffer, and a cursor that falls behind its oldest boundary is
   * the slow-consumer signal. Re-entrant appends during a listener are picked up by this loop
   * because `draining` makes the producer's pump call a no-op for this subscriber.
   */
  private pump(session: MutableStreamSession, subscriber: StreamSubscriber): void {
    if (!subscriber.active || subscriber.draining) return;
    subscriber.draining = true;
    try {
      for (;;) {
        if (!subscriber.active || !session.subscribers.has(subscriber)) return;
        const oldestBoundary = session.events.length > 0 ? session.events[0]!.seq : session.lastSeq + 1;
        if (subscriber.cursor < oldestBoundary - 1) {
          this.failSubscriber(session, subscriber, "STREAM_SLOW_CONSUMER");
          return;
        }
        if (subscriber.cursor >= session.lastSeq) {
          if (session.state === "terminal") this.retire(session, subscriber);
          return;
        }
        const next = session.events[subscriber.cursor + 1 - oldestBoundary];
        if (!next) {
          this.failSubscriber(session, subscriber, "STREAM_SLOW_CONSUMER");
          return;
        }
        subscriber.cursor = next.seq;
        try {
          subscriber.listener(next);
        } catch {
          this.failSubscriber(session, subscriber, "STREAM_LISTENER_FAILED");
          return;
        }
      }
    } finally {
      subscriber.draining = false;
    }
  }
}

export interface CompanionTurnCancelOutcome {
  readonly attemptId: string;
  readonly cancelled: boolean;
  readonly alreadyCancelled: boolean;
  /** On an idempotent repeat this is the original reason, not the argument of the repeat call. */
  readonly reasonCode: CompanionAttemptReasonCode;
}

export interface CompanionTurnCancellationHandle {
  readonly attemptId: string;
  readonly signal: AbortSignal;
  /** True once cancel() has aborted the signal or the handle has been unregistered. */
  readonly settled: boolean;
  cancel(reasonCode?: CompanionAttemptReasonCode): CompanionTurnCancelOutcome;
  unregister(): boolean;
}

export interface CompanionTurnCancellationRegistryOptions {
  readonly maxEntries?: number;
}

interface CancellationEntry {
  readonly attemptId: string;
  readonly controller: AbortController;
  reasonCode: CompanionAttemptReasonCode | null;
  settled: boolean;
  registered: boolean;
}

/**
 * One AbortController per attempt. `cancel` aborts exactly once with a closed safe reason code and
 * never appends broker events: the coordinator records `cancelled` on the stream after convergence.
 */
export class CompanionTurnCancellationRegistry {
  private readonly entries = new Map<string, CancellationEntry>();
  private readonly maxEntries: number;

  constructor(options: CompanionTurnCancellationRegistryOptions = {}) {
    if (!isPlainRecord(options)) throw new CompanionCancellationError("CANCEL_INVALID");
    for (const key of Object.keys(options)) {
      if (key !== "maxEntries") throw new CompanionCancellationError("CANCEL_INVALID");
    }
    const maxEntries = options.maxEntries;
    if (maxEntries !== undefined) {
      if (
        typeof maxEntries !== "number"
        || !Number.isSafeInteger(maxEntries)
        || maxEntries < 1
        || maxEntries > COMPANION_STREAM_LIMITS.maxMaxCancelEntries
      ) {
        throw new CompanionCancellationError("CANCEL_INVALID");
      }
    }
    this.maxEntries = maxEntries ?? COMPANION_STREAM_LIMITS.defaultMaxCancelEntries;
  }

  get size(): number {
    return this.entries.size;
  }

  private static assertAttemptId(value: unknown): asserts value is string {
    if (!isAttemptId(value)) throw new CompanionCancellationError("CANCEL_INVALID");
  }

  private static assertReason(value: unknown): CompanionAttemptReasonCode {
    if (!isReasonCode(value)) throw new CompanionCancellationError("CANCEL_INVALID");
    return value;
  }

  /** Register a fresh attempt. A duplicate live registration is a conflict, never a second signal. */
  register(attemptId: string): CompanionTurnCancellationHandle {
    CompanionTurnCancellationRegistry.assertAttemptId(attemptId);
    if (this.entries.has(attemptId)) throw new CompanionCancellationError("CANCEL_CONFLICT");
    if (this.entries.size >= this.maxEntries) throw new CompanionCancellationError("CANCEL_CAPACITY");
    const controller = new AbortController();
    const entry: CancellationEntry = {
      attemptId,
      controller,
      reasonCode: null,
      settled: false,
      registered: true,
    };
    this.entries.set(attemptId, entry);
    const registry = this;
    return Object.freeze({
      attemptId,
      get signal(): AbortSignal {
        return controller.signal;
      },
      get settled(): boolean {
        return entry.settled;
      },
      cancel(reasonCode: CompanionAttemptReasonCode = "owner_cancelled"): CompanionTurnCancelOutcome {
        return registry.cancelEntry(entry, reasonCode);
      },
      unregister(): boolean {
        return registry.unregisterEntry(entry);
      },
    });
  }

  /** Abort one attempt's signal exactly once. Unknown ids and unsafe reasons are typed failures. */
  cancel(
    attemptId: string,
    reasonCode: CompanionAttemptReasonCode = "owner_cancelled",
  ): CompanionTurnCancelOutcome {
    CompanionTurnCancellationRegistry.assertAttemptId(attemptId);
    const reason = CompanionTurnCancellationRegistry.assertReason(reasonCode);
    const entry = this.entries.get(attemptId);
    if (!entry) throw new CompanionCancellationError("CANCEL_NOT_FOUND");
    return this.cancelEntry(entry, reason);
  }

  /** Idempotent cleanup after the attempt is terminal. Never aborts the signal. */
  unregister(attemptId: string): boolean {
    CompanionTurnCancellationRegistry.assertAttemptId(attemptId);
    const entry = this.entries.get(attemptId);
    if (!entry) return false;
    return this.unregisterEntry(entry);
  }

  private cancelEntry(
    entry: CancellationEntry,
    reasonCode: CompanionAttemptReasonCode,
  ): CompanionTurnCancelOutcome {
    const reason = CompanionTurnCancellationRegistry.assertReason(reasonCode);
    if (!entry.registered || this.entries.get(entry.attemptId) !== entry) {
      throw new CompanionCancellationError("CANCEL_NOT_FOUND");
    }
    if (entry.controller.signal.aborted) {
      return Object.freeze({
        attemptId: entry.attemptId,
        cancelled: false,
        alreadyCancelled: true,
        reasonCode: entry.reasonCode ?? reason,
      });
    }
    entry.reasonCode = reason;
    entry.settled = true;
    entry.controller.abort(reason);
    return Object.freeze({
      attemptId: entry.attemptId,
      cancelled: true,
      alreadyCancelled: false,
      reasonCode: reason,
    });
  }

  private unregisterEntry(entry: CancellationEntry): boolean {
    if (!entry.registered) return false;
    entry.registered = false;
    entry.settled = true;
    if (this.entries.get(entry.attemptId) === entry) this.entries.delete(entry.attemptId);
    return true;
  }
}

export interface CompanionTurnStreamFinishInput {
  readonly threadId: string;
  readonly assistantMessageId: string;
  readonly turnId: string;
  readonly finishKind: CompanionAttemptFinishKind;
  readonly sources?: readonly CompanionSource[];
  readonly proposals?: readonly CompanionProposal[];
  readonly actionCapabilities?: readonly string[];
  readonly usage?: CompanionAttemptUsage;
}

/**
 * Thin coordinator helper over one broker session. `started` is emitted lazily at seq 1 before the
 * first event. `finish` is idempotent for the same producer (it returns the already appended final
 * event); other terminal calls are never rewritten. The broker remains the validator and authority.
 */
export interface CompanionTurnStreamProducer {
  readonly attemptId: string;
  start(): CompanionStoredStreamEvent;
  sendDelta(delta: string): CompanionStoredStreamEvent;
  toolStatus(
    name: string,
    status: CompanionStreamToolStatus,
    safeSummary?: string,
  ): CompanionStoredStreamEvent;
  usage(usage: CompanionAttemptUsage): CompanionStoredStreamEvent;
  finish(input: CompanionTurnStreamFinishInput): CompanionStoredStreamEvent;
  fail(code: CompanionStreamErrorEventCode, phase?: CompanionStreamErrorPhase): CompanionStoredStreamEvent;
  cancel(reasonCode?: CompanionAttemptReasonCode): CompanionStoredStreamEvent;
}

export function createTurnStreamProducer(
  broker: CompanionTurnStreamBroker,
  attemptId: string,
): CompanionTurnStreamProducer {
  let started: CompanionStoredStreamEvent | null = null;
  let finished: CompanionStoredStreamEvent | null = null;
  const ensureStarted = (): void => {
    if (started === null) started = broker.append(attemptId, { type: "started" });
  };
  const producer: CompanionTurnStreamProducer = {
    attemptId,
    start(): CompanionStoredStreamEvent {
      ensureStarted();
      return started!;
    },
    sendDelta(delta: string): CompanionStoredStreamEvent {
      ensureStarted();
      return broker.append(attemptId, { type: "text-delta", delta });
    },
    toolStatus(
      name: string,
      status: CompanionStreamToolStatus,
      safeSummary?: string,
    ): CompanionStoredStreamEvent {
      ensureStarted();
      return broker.append(attemptId, safeSummary === undefined
        ? { type: "tool-status", name, status }
        : { type: "tool-status", name, status, safeSummary });
    },
    usage(usage: CompanionAttemptUsage): CompanionStoredStreamEvent {
      ensureStarted();
      return broker.append(attemptId, { type: "usage", usage });
    },
    finish(input: CompanionTurnStreamFinishInput): CompanionStoredStreamEvent {
      if (finished !== null) return finished;
      ensureStarted();
      const event = broker.append(attemptId, { type: "final", ...input });
      finished = event;
      return event;
    },
    fail(code: CompanionStreamErrorEventCode, phase?: CompanionStreamErrorPhase): CompanionStoredStreamEvent {
      ensureStarted();
      return broker.append(
        attemptId,
        phase === undefined ? { type: "error", code } : { type: "error", code, phase },
      );
    },
    cancel(reasonCode: CompanionAttemptReasonCode = "owner_cancelled"): CompanionStoredStreamEvent {
      ensureStarted();
      return broker.append(attemptId, { type: "cancelled", reasonCode });
    },
  };
  return Object.freeze(producer);
}
