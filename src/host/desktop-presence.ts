/**
 * SuperFish desktop presence exporter (MIT).
 *
 * A loopback-only, bearer-authenticated bridge for the owner's desktop pet:
 * - read-only projection of already-decided owner attention and due commitments, whose display
 *   receipts never mutate SuperFish's authoritative attention state;
 * - the owner's own companion conversation through SuperFish's HomeService.
 * Companion replies may carry a pending proposal prompt, but this bridge never confirms or dismisses
 * one: the legacy `/v1/chat/proposal` write route is retired (410) and proposal decisions happen only
 * in the trusted SuperFish homepage owner session. It never exposes corpus/project-memory bodies,
 * accepts arbitrary memory text, grants approvals, or carries tool-carrier management (there is no
 * carrier status/provision/grant/revoke/invoke route).
 * The wire protocol is intentionally reimplemented here without importing AGPL desktop-shell code.
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { COMPANION_ATTEMPT_FINISH_KINDS, COMPANION_ATTEMPT_REASON_CODES } from "../domain/companion-attempt.ts";
import { isCompanionThreadId, type CompanionDelivery, type CompanionRecord } from "../domain/companion.ts";
import { redactPresenceText } from "../domain/presence-redact.ts";
import { isSafeHostSessionId } from "../domain/session-alert-view.ts";
import type { AttentionItemView } from "../domain/storage-port.ts";
import { join } from "node:path";
import type { SessionAlert, SessionAlertKind } from "./dsh-session-alerts.ts";
import { COMPANION_BUILTIN_SYSTEM_STATUS_DISPLAY_NAME } from "../app/companion-capability-builtin.ts";
import { SESSION_OPEN_NONCE_RE, type SessionOpenTicketStore } from "./session-open-tickets.ts";
import {
  isSessionAnswerEligible,
  sessionAnswerIssueInputForAlert,
  SESSION_ANSWER_NONCE_RE,
  type SessionAnswerTicketStore,
} from "./session-answer-tickets.ts";

export type PresenceKind = "question" | "approval" | "reminder" | "commitment" | "attention";
export type ReceiptAction = "shown" | "dismissed";
/** The pairing file's clientId (it is a role name, not an identity; see serverInstanceId). */
export const DESKTOP_PRESENCE_CLIENT_ID = "desktop-pet";

export interface PresenceExportItem {
  readonly id: string;
  readonly kind: PresenceKind;
  readonly title: string;
  readonly summary: string;
  readonly sourceRevision: string;
  readonly priority: number;
  readonly createdAt: string;
  readonly dueAt: string | null;
  readonly expiresAt: string | null;
  readonly openTarget: string | null;
  /**
   * Phase II P4: opaque one-time session-open ticket, carried ONLY on active session-alert items
   * in the pairing-bearer presence snapshot/SSE. Never part of an owner-panel DTO.
   */
  readonly openTicket?: string;
  /**
   * Phase II P4-A1: opaque one-time session-answer ticket for a waiting_answer item that is
   * exactly one single-select question with 2..12 options. The two snapshot fields are the
   * exact question text / option labels the ticket's questionDigest covers (plain text only;
   * never HTML). All three fields exist ONLY on the pairing-bearer presence channel.
   */
  readonly answerTicket?: string;
  readonly answerQuestion?: string;
  readonly answerOptions?: readonly string[];
}

export interface PresenceSnapshot {
  readonly protocolVersion: 1;
  readonly serverInstanceId: string;
  readonly sequence: number;
  readonly generatedAt: string;
  readonly items: readonly PresenceExportItem[];
}

type Delta =
  | { readonly type: "upsert"; readonly sequence: number; readonly item: PresenceExportItem }
  | { readonly type: "remove"; readonly sequence: number; readonly id: string };

export interface PresenceFeed {
  readonly attention?: readonly AttentionItemView[];
  readonly commitments?: readonly CompanionRecord[];
  /** DSH 会话内存提醒的只读快照；只投影 status=active 的条目。 */
  readonly sessionAlerts?: readonly SessionAlert[];
}

export interface PresenceExportReceipt {
  readonly receiptId: string;
  readonly clientId: string;
  readonly itemId: string;
  readonly itemRevision: string;
  readonly action: ReceiptAction;
  readonly receivedAt: string;
}

export interface DesktopPresenceExportOptions {
  readonly stateDirectory: string;
  readonly feed: () => PresenceFeed;
  readonly host?: "127.0.0.1" | "::1";
  readonly port?: number;
  /** Optional explicit token (>=32 chars); normally reused/generated from the private state directory. */
  readonly token?: string;
  readonly pollIntervalMs?: number;
  readonly now?: () => number;
  readonly log?: (level: "info" | "warn", event: string, fields?: Record<string, unknown>) => void;
  /** SuperFish's own conversation service. Present only when the host attaches it. */
  readonly chat?: (input: DesktopChatRequest, signal: AbortSignal) => Promise<unknown>;
  /**
   * Optional opt-in streaming consultation. Absent => POST /v1/chat/stream answers 501
   * STREAM_UNAVAILABLE and never calls a model. The returned handle reads a host-owned stream;
   * `signal` aborts only while this call is still pending (client went away before hand-off).
   */
  readonly streamChat?: (input: DesktopChatRequest, signal: AbortSignal) => Promise<DesktopChatStreamHandle>;
  /**
   * Optional host lookup for GET /v1/chat/stream/:attemptId replay/resume. The host owns the
   * bounded buffer and its TTL; null/undefined means unknown or no longer resumable (404).
   * Absent => GET answers 404 STREAM_NOT_FOUND.
   */
  readonly resumeChatStream?: (attemptId: string, afterSeq: number) => DesktopChatStreamHandle | null;
  /** Stream read polling interval in ms (default 20, minimum 1). */
  readonly streamPollIntervalMs?: number;
  /** Maximum wait for a slow client socket to drain before destroying it (default 5000 ms). */
  readonly streamWriteTimeoutMs?: number;
  /**
   * Phase II P4: one-time session-open ticket store. When supplied, active session-alert presence
   * items gain `openTicket` and `POST /v1/session-open` redeems it for a pending renderer request.
   * Absent => no openTicket field and the route does not exist (behaviour unchanged).
   */
  readonly sessionOpenTickets?: SessionOpenTicketStore;
  /** Per-clientId attempts allowed per minute on POST /v1/session-open (default 10). */
  readonly sessionOpenRateLimitPerMinute?: number;
  /**
   * Phase II P4-A1: one-time session-answer ticket store. When supplied, eligible active
   * waiting_answer items gain `answerTicket` (plus answerQuestion/answerOptions) and
   * `POST /v1/session-answer` redeems one option choice for the original question promise.
   */
  readonly sessionAnswerTickets?: SessionAnswerTicketStore;
  /** Per-clientId attempts allowed per minute on POST /v1/session-answer (default 10). */
  readonly sessionAnswerRateLimitPerMinute?: number;
  /** Override the snapshot serverInstanceId (tests); defaults to a fresh random UUID. */
  readonly serverInstanceId?: string;
}

export interface DesktopChatRequest {
  readonly requestId: string;
  readonly text: string;
  readonly threadId?: string;
  readonly previousId?: string;
  readonly includeLocalHistory?: boolean;
  /**
   * Fixed by this loopback desktop bridge; never copied from the HTTP request body.
   * It asks HomeService for the desktop-pet brief delivery channel only.
   */
  readonly delivery: CompanionDelivery;
}

export class DesktopChatError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "DesktopChatError";
    this.status = status;
    this.code = code;
  }
}

/** Closed transport error codes emitted in the terminal `stream-error` NDJSON frame. */
export type DesktopChatStreamErrorCode =
  | "STREAM_GAP"
  | "STREAM_EXPIRED"
  | "STREAM_NOT_FOUND"
  | "STREAM_INVALID"
  | "STREAM_UNAVAILABLE";

/**
 * One bounded read of a host-owned turn stream. `terminal` means the stream has reached its
 * terminal event (the same meaning as CompanionTurnStreamBroker's terminal info); it does NOT
 * imply this page contains the last buffered event. The transport keeps reading until a read
 * returns no events while `terminal` is true, so paged terminal histories are drained fully.
 * `nextSeq` is informational only: the transport advances solely by validated `event.seq`.
 * `gap` may be "STREAM_GAP", "STREAM_EXPIRED", another host code, or null.
 */
export interface DesktopChatStreamReadResult {
  readonly events: readonly unknown[];
  readonly nextSeq?: number;
  readonly terminal?: boolean | null;
  readonly gap?: string | { readonly code: string } | null;
}

/**
 * Per-connection reader handle over a host-owned attempt stream.
 * - `readSince` returns only safe visible events; each `seq` must be cursor + 1.
 * - `cancel` is invoked ONLY by POST /v1/chat/cancel (with "owner_cancelled").
 * - `close` releases only this connection's reader; it must not cancel the turn or drop the
 *   host replay buffer, so a disconnected client can resume through GET.
 * - `done`, when supplied, is observed for active-registry cleanup only (never awaited by HTTP).
 */
export interface DesktopChatStreamHandle {
  readonly attemptId: string;
  readSince(
    afterSeq: number,
    maxEvents?: number,
  ): DesktopChatStreamReadResult | Promise<DesktopChatStreamReadResult>;
  cancel?(reasonCode?: string): unknown | Promise<unknown>;
  done?: Promise<unknown>;
  close?(): void;
}

/** One whitelisted stored event as it appears inside an NDJSON `event` frame. */
export interface DesktopChatStreamWireEvent {
  readonly seq: number;
  readonly type: string;
  readonly [key: string]: unknown;
}

/** Wire frames of the NDJSON chat stream (`application/x-ndjson; charset=utf-8`). */
export type DesktopChatStreamFrame =
  | {
      readonly type: "event";
      readonly attemptId: string;
      readonly event: DesktopChatStreamWireEvent;
    }
  | { readonly type: "stream-error"; readonly attemptId: string; readonly code: DesktopChatStreamErrorCode };

const DESKTOP_STREAM_ATTEMPT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const DESKTOP_STREAM_READ_BATCH = 128;
const DESKTOP_STREAM_DEFAULT_POLL_MS = 20;
const DESKTOP_STREAM_DEFAULT_WRITE_TIMEOUT_MS = 5_000;
const DESKTOP_STREAM_MAX_ACTIVE_HANDLES = 128;
const DESKTOP_STREAM_USAGE_KEYS = Object.freeze([
  "inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens",
] as const);
const DESKTOP_STREAM_TOOL_STATUSES: ReadonlySet<string> = new Set(["running", "ok", "denied", "failed"]);
const DESKTOP_STREAM_ERROR_PHASES: ReadonlySet<string> = new Set(["before-send", "after-send", "streaming", "finalizing"]);
const DESKTOP_STREAM_ERROR_EVENT_CODES: ReadonlySet<string> = new Set([
  ...COMPANION_ATTEMPT_REASON_CODES, "model_unavailable", "context_invalid", "invalid_output", "internal_error",
]);
const DESKTOP_STREAM_FINISH_KINDS: ReadonlySet<string> = new Set(COMPANION_ATTEMPT_FINISH_KINDS);
const DESKTOP_STREAM_REASON_CODES: ReadonlySet<string> = new Set(COMPANION_ATTEMPT_REASON_CODES);
const DESKTOP_STREAM_HTTP_ERRORS: Readonly<Record<string, { readonly status: number; readonly message: string }>> = Object.freeze({
  STREAM_GAP: { status: 409, message: "流缓冲已覆盖旧序号，请以权威请求记录对账。" },
  STREAM_EXPIRED: { status: 409, message: "流缓冲已过期，请以权威请求记录对账。" },
  STREAM_NOT_FOUND: { status: 404, message: "找不到该请求的流会话，请以权威请求记录对账。" },
  STREAM_CONFLICT: { status: 409, message: "该请求的流会话状态冲突，请稍后重试。" },
  STREAM_TERMINAL: { status: 409, message: "该请求的流会话已经终止。" },
  STREAM_INVALID: { status: 400, message: "流请求参数无效。" },
  STREAM_CAPACITY: { status: 503, message: "流会话数量已达上限，请稍后重试。" },
  STREAM_SLOW_CONSUMER: { status: 503, message: "流读取落后于有界缓冲，请重新续读。" },
  STREAM_EVENT_TOO_LARGE: { status: 502, message: "流事件超出安全上限。" },
  STREAM_LISTENER_FAILED: { status: 502, message: "流读取暂时不可用，请稍后再试。" },
  STREAM_UNAVAILABLE: { status: 502, message: "SuperFish 流式对话暂时不可用，请稍后再试。" },
  CANCEL_NOT_FOUND: { status: 404, message: "找不到可取消的请求。" },
  CANCEL_CONFLICT: { status: 409, message: "该请求的取消状态冲突。" },
  CANCEL_INVALID: { status: 400, message: "取消请求无效。" },
  CANCEL_CAPACITY: { status: 503, message: "取消请求已达上限，请稍后再试。" },
  CANCEL_UNAVAILABLE: { status: 502, message: "SuperFish 暂时无法取消该请求，请稍后再试。" },
});
const DESKTOP_STREAM_HTTP_CODES: ReadonlySet<string> = new Set([
  "STREAM_GAP", "STREAM_EXPIRED", "STREAM_NOT_FOUND", "STREAM_CONFLICT", "STREAM_TERMINAL", "STREAM_INVALID",
  "STREAM_CAPACITY", "STREAM_SLOW_CONSUMER", "STREAM_EVENT_TOO_LARGE", "STREAM_LISTENER_FAILED",
]);
const DESKTOP_STREAM_CANCEL_CODES: ReadonlySet<string> = new Set([
  "CANCEL_NOT_FOUND", "CANCEL_CONFLICT", "CANCEL_INVALID", "CANCEL_CAPACITY",
]);
const DESKTOP_STREAM_LIVE_ERROR_CODES: ReadonlySet<string> = new Set([
  "STREAM_GAP", "STREAM_EXPIRED", "STREAM_NOT_FOUND", "STREAM_INVALID",
]);

function codedError(error: unknown): string | null {
  if (typeof error !== "object" || error === null) return null;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : null;
}

function liveStreamErrorCode(error: unknown): DesktopChatStreamErrorCode {
  const code = codedError(error);
  return code !== null && DESKTOP_STREAM_LIVE_ERROR_CODES.has(code)
    ? (code as DesktopChatStreamErrorCode)
    : "STREAM_UNAVAILABLE";
}

function liveGapErrorCode(gap: string): DesktopChatStreamErrorCode {
  if (gap === "STREAM_EXPIRED") return "STREAM_EXPIRED";
  if (gap === "STREAM_NOT_FOUND") return "STREAM_NOT_FOUND";
  if (gap === "STREAM_INVALID") return "STREAM_INVALID";
  return "STREAM_GAP";
}

function initialGapError(gap: string): DesktopChatError {
  if (gap === "STREAM_GAP") return new DesktopChatError(409, "STREAM_GAP", DESKTOP_STREAM_HTTP_ERRORS.STREAM_GAP!.message);
  if (gap === "STREAM_EXPIRED") return new DesktopChatError(409, "STREAM_EXPIRED", DESKTOP_STREAM_HTTP_ERRORS.STREAM_EXPIRED!.message);
  return new DesktopChatError(404, "STREAM_NOT_FOUND", DESKTOP_STREAM_HTTP_ERRORS.STREAM_NOT_FOUND!.message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function sanitizeStreamUsage(value: unknown): Record<string, number | null> | null {
  if (!isRecord(value)) return null;
  const usage: Record<string, number | null> = {};
  for (const key of DESKTOP_STREAM_USAGE_KEYS) {
    const raw = value[key];
    if (raw === undefined) continue;
    if (raw === null) { usage[key] = null; continue; }
    if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 0) return null;
    usage[key] = raw;
  }
  return usage;
}

function sanitizeStreamSources(value: unknown): Record<string, unknown>[] | null {
  if (!Array.isArray(value)) return null;
  const sources: Record<string, unknown>[] = [];
  for (const item of value) {
    if (!isRecord(item)) return null;
    if (typeof item.kind !== "string" || typeof item.id !== "string"
      || typeof item.title !== "string" || typeof item.excerpt !== "string") return null;
    const source: Record<string, unknown> = { kind: item.kind, id: item.id, title: item.title, excerpt: item.excerpt };
    if (typeof item.signature === "string") source.signature = item.signature;
    sources.push(source);
  }
  return sources;
}

function sanitizeStreamProposals(value: unknown): Record<string, unknown>[] | null {
  if (!Array.isArray(value)) return null;
  const proposals: Record<string, unknown>[] = [];
  for (const item of value) {
    if (!isRecord(item)) return null;
    if (item.kind === "theme") {
      if ((item.theme !== "dark" && item.theme !== "light" && item.theme !== "auto") || typeof item.text !== "string") return null;
      proposals.push({ kind: "theme", theme: item.theme, text: item.text });
    } else if (item.kind === "quiet") {
      if (typeof item.quiet !== "boolean" || typeof item.text !== "string") return null;
      proposals.push({ kind: "quiet", quiet: item.quiet, text: item.text });
    } else if (item.kind === "memory" || item.kind === "commitment" || item.kind === "reflection") {
      if (typeof item.text !== "string") return null;
      const proposal: Record<string, unknown> = { kind: item.kind, text: item.text };
      if (typeof item.dueAt === "string") proposal.dueAt = item.dueAt;
      proposals.push(proposal);
    } else return null;
  }
  return proposals;
}

function sanitizeStreamCapabilities(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const capabilities: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item.startsWith("cac1_")) return null;
    capabilities.push(item);
  }
  return capabilities;
}

/** Closed-key, closed-value reserialization of one visible stream event; never copies unknown keys. */
function sanitizeDesktopStreamEvent(raw: unknown): Record<string, unknown> | null {
  if (!isRecord(raw)) return null;
  const type = raw.type;
  switch (type) {
    case "started":
      return { type: "started" };
    case "text-delta":
      return typeof raw.delta === "string" ? { type: "text-delta", delta: raw.delta } : null;
    case "tool-status": {
      if (typeof raw.name !== "string" || typeof raw.status !== "string" || !DESKTOP_STREAM_TOOL_STATUSES.has(raw.status)) return null;
      if (raw.safeSummary !== undefined && typeof raw.safeSummary !== "string") return null;
      const event: Record<string, unknown> = { type: "tool-status", name: raw.name, status: raw.status };
      if (raw.safeSummary !== undefined) event.safeSummary = raw.safeSummary;
      return event;
    }
    case "usage": {
      const usage = sanitizeStreamUsage(raw.usage);
      return usage === null ? null : { type: "usage", usage };
    }
    case "final": {
      if (!isCompanionThreadId(raw.threadId)) return null;
      if (typeof raw.assistantMessageId !== "string" || typeof raw.turnId !== "string"
        || typeof raw.finishKind !== "string" || !DESKTOP_STREAM_FINISH_KINDS.has(raw.finishKind)) return null;
      const event: Record<string, unknown> = {
        type: "final", threadId: raw.threadId,
        assistantMessageId: raw.assistantMessageId, turnId: raw.turnId, finishKind: raw.finishKind,
      };
      if (raw.sources !== undefined) {
        const sources = sanitizeStreamSources(raw.sources);
        if (sources === null) return null;
        event.sources = sources;
      }
      if (raw.proposals !== undefined) {
        const proposals = sanitizeStreamProposals(raw.proposals);
        if (proposals === null) return null;
        event.proposals = proposals;
      }
      if (raw.actionCapabilities !== undefined) {
        const capabilities = sanitizeStreamCapabilities(raw.actionCapabilities);
        if (capabilities === null) return null;
        event.actionCapabilities = capabilities;
      }
      if (raw.usage !== undefined) {
        const usage = sanitizeStreamUsage(raw.usage);
        if (usage === null) return null;
        event.usage = usage;
      }
      return event;
    }
    case "error": {
      if (typeof raw.code !== "string" || !DESKTOP_STREAM_ERROR_EVENT_CODES.has(raw.code)) return null;
      if (raw.phase !== undefined && (typeof raw.phase !== "string" || !DESKTOP_STREAM_ERROR_PHASES.has(raw.phase))) return null;
      const event: Record<string, unknown> = { type: "error", code: raw.code };
      if (raw.phase !== undefined) event.phase = raw.phase;
      return event;
    }
    case "cancelled":
      return typeof raw.reasonCode === "string" && DESKTOP_STREAM_REASON_CODES.has(raw.reasonCode)
        ? { type: "cancelled", reasonCode: raw.reasonCode }
        : null;
    default:
      return null;
  }
}

interface DesktopStreamBatch {
  readonly events: ReadonlyArray<Record<string, unknown>>;
  readonly nextSeq: number;
}

interface PreparedDesktopStreamBatch extends DesktopStreamBatch {
  readonly terminal: boolean;
}

/** Enforces seq = cursor + 1 with no duplicates/rollback, then reserializes only whitelisted fields. */
function buildDesktopStreamBatch(events: readonly unknown[], afterSeq: number): DesktopStreamBatch | null {
  let cursor = afterSeq;
  const wireEvents: Record<string, unknown>[] = [];
  for (const raw of events) {
    if (!isRecord(raw)) return null;
    const seq = raw.seq;
    if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq !== cursor + 1) return null;
    const payload = sanitizeDesktopStreamEvent(raw);
    if (payload === null) return null;
    wireEvents.push({ seq, ...payload });
    cursor = seq;
  }
  return { events: wireEvents, nextSeq: cursor };
}

interface NormalizedDesktopStreamRead {
  readonly events: readonly unknown[];
  readonly terminal: boolean;
  readonly gap: string | null;
}

function normalizeDesktopStreamRead(value: unknown): NormalizedDesktopStreamRead | null {
  if (!isRecord(value) || !Array.isArray(value.events)) return null;
  const rawTerminal = value.terminal;
  if (rawTerminal !== undefined && rawTerminal !== null
    && typeof rawTerminal !== "boolean" && typeof rawTerminal !== "object") return null;
  let gap: string | null = null;
  if (value.gap !== undefined && value.gap !== null) {
    if (typeof value.gap === "string") gap = value.gap;
    else if (isRecord(value.gap) && typeof value.gap.code === "string") gap = value.gap.code;
    else return null;
  }
  return {
    events: value.events,
    terminal: rawTerminal === true || (typeof rawTerminal === "object" && rawTerminal !== null),
    gap,
  };
}

/** `afterSeq` query parsing: absent => 0; digits only, at most 16 chars, safe non-negative integer. */
function parseDesktopStreamCursor(raw: string | null): number | null {
  if (raw === null) return 0;
  if (!/^\d{1,16}$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
}

/** Only opaque ids and bounded plain conversation text cross the local bridge. */
export function parseDesktopChatRequest(value: unknown): DesktopChatRequest {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new DesktopChatError(400, "INVALID_CHAT", "对话请求格式无效");
  const body = value as Record<string, unknown>;
  if (typeof body.requestId !== "string" || !ITEM_ID.test(body.requestId)) throw new DesktopChatError(400, "INVALID_CHAT", "requestId 无效");
  if (typeof body.text !== "string") throw new DesktopChatError(400, "INVALID_CHAT", "text 必须是字符串");
  const text = body.text.replace(/\u0000/g, "").trim();
  const length = Array.from(text).length;
  if (length === 0 || length > 4000) throw new DesktopChatError(400, "INVALID_CHAT", "text 长度需在 1–4000 字符之间");
  for (const key of ["threadId", "previousId"] as const) {
    const id = body[key];
    if (id !== undefined && (typeof id !== "string" || !ITEM_ID.test(id))) throw new DesktopChatError(400, "INVALID_CHAT", `${key} 无效`);
  }
  if (body.includeLocalHistory !== undefined && typeof body.includeLocalHistory !== "boolean") throw new DesktopChatError(400, "INVALID_CHAT", "includeLocalHistory 必须是布尔值");
  return {
    requestId: body.requestId, text, delivery: "desktop-pet",
    ...(typeof body.threadId === "string" ? { threadId: body.threadId } : {}),
    ...(typeof body.previousId === "string" ? { previousId: body.previousId } : {}),
    ...(typeof body.includeLocalHistory === "boolean" ? { includeLocalHistory: body.includeLocalHistory } : {}),
  };
}

const ITEM_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const REVISION = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/;
const RECEIPT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,199}$/;
const PENDING_STATUSES = new Set(["open", "delivered", "escalated"]);
const ATTENTION_TITLES: Readonly<Record<string, string>> = {
  approval: "有一项事情等你确认",
  review: "有一项内容等你评审",
  ready: "有一项已经准备好，等你看一眼",
  stuck: "有事项受阻，需要你留意",
  alert: "SuperFish 有一件事想提醒你",
};
const SESSION_ALERT_TITLES: Readonly<Record<SessionAlertKind, string>> = {
  waiting_answer: "有一个问题等你回答",
  waiting_approval: "有一项操作等你确认",
  error: "有一轮任务出错了",
  interrupted: "有一轮任务已中断",
  completed: "有一轮任务已完成",
};

/**
 * Authoritative `mem_admissions` facts relevant to a desktop reminder's freshness.
 * Kept as loose strings so an unexpected persisted value is treated as unknown (keep), not terminal.
 */
export interface AdmissionAttentionState {
  readonly status?: string | null;
  readonly readyState?: string | null;
}

/** Looks up one admission's decision state by `source_id`; null/undefined means unknown or unreadable. */
export type AdmissionAttentionStateLookup = (
  proposalId: string,
) => AdmissionAttentionState | null | undefined;

/** Structural result subset of `SuperfishEngine.getAdmissionDecisionState` (no host/domain import needed). */
export type AdmissionAttentionStateReadResult =
  | { readonly ok: true; readonly data: AdmissionAttentionState | null }
  | { readonly ok: false };

export interface AdmissionAttentionStateReader {
  getAdmissionDecisionState(proposalId: string): AdmissionAttentionStateReadResult;
}

/** Real `mem_admissions.status` terminal values; `decided` is a `ready_state`, not a status. */
const TERMINAL_ADMISSION_STATUSES: ReadonlySet<string> = new Set([
  "rejected", "published", "admitted", "withdrawn",
]);
/** Real `mem_admissions.ready_state` terminal values (schema allows brewing/ready/decided/archived). */
const TERMINAL_ADMISSION_READY_STATES: ReadonlySet<string> = new Set(["decided", "archived"]);

/**
 * True only for a reminder sourced from an admission AND when the authoritative `mem_admissions`
 * row can be read and is demonstrably terminal.
 *
 * Deliberately conservative so a normal reminder is never swallowed:
 * - only `sourceKind === "admission"` is checked; every other source is left to the existing projector;
 * - terminal = `status` in rejected/published/admitted/withdrawn OR `readyState` in decided/archived;
 * - `proposed` + `brewing`/`ready` (and any unknown value) stays visible;
 * - a missing row, unknown/unreadable state, thrown lookup, or unavailable lookup keeps the reminder.
 *
 * Pure: never mutates the attention view or any authoritative row, and never writes sf_attention.
 */
export function isStaleAdmissionAttention(
  view: Pick<AttentionItemView, "sourceKind" | "sourceId">,
  statusLookup: AdmissionAttentionStateLookup,
): boolean {
  if (view.sourceKind !== "admission") return false;
  if (typeof view.sourceId !== "string" || view.sourceId.length === 0) return false;
  let state: AdmissionAttentionState | null | undefined;
  try {
    state = statusLookup(view.sourceId);
  } catch {
    return false;
  }
  if (!state) return false;
  const status = typeof state.status === "string" ? state.status : "";
  const readyState = typeof state.readyState === "string" ? state.readyState : "";
  return TERMINAL_ADMISSION_STATUSES.has(status) || TERMINAL_ADMISSION_READY_STATES.has(readyState);
}

/** Returns a new array without stale admission reminders; input rows are neither mutated nor frozen. */
export function filterStaleAdmissionAttention<T extends Pick<AttentionItemView, "sourceKind" | "sourceId">>(
  rows: readonly T[],
  statusLookup: AdmissionAttentionStateLookup,
): T[] {
  return rows.filter((row) => !isStaleAdmissionAttention(row, statusLookup));
}

/**
 * Host adapter: reads admission state through the engine's existing single-writer SQLite facade
 * (`StoragePort.getAdmissionDecisionState`), never a second DB connection and never a write.
 * Error results and thrown readers become `undefined` (unknown) so the reminder is kept.
 */
export function admissionStateLookupFromEngine(
  engine: AdmissionAttentionStateReader,
): AdmissionAttentionStateLookup {
  return (proposalId) => {
    try {
      const result = engine.getAdmissionDecisionState(proposalId);
      return result.ok ? result.data : undefined;
    } catch {
      return undefined;
    }
  };
}

function nowIso(clock: () => number): string {
  return new Date(clock()).toISOString();
}

function chars(text: string, max: number): string {
  return Array.from(text).slice(0, max).join("");
}

function plain(text: unknown, max: number): string {
  if (typeof text !== "string") return "";
  return chars(text.replace(/[\u0000-\u001F\u007F-\u009F]/g, " ").replace(/\s+/g, " ").trim(), max).trim();
}

/** 所有进入 PresenceExportItem.summary 的自由文本统一走同一套凭据+路径脱敏。 */
function summaryText(raw: unknown, max: number): string {
  return typeof raw === "string" ? plain(redactPresenceText(raw), max) : "";
}

/** 日志与错误响应同样不能回显原始 error.message 中的令牌或路径。 */
function logErrorText(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return plain(redactPresenceText(raw), 500);
}

function sessionAlertSummary(raw: string, sessionTitle?: string): string {
  const summary = summaryText(raw, 180) || "有一条会话提醒";
  const title = sessionTitle ? summaryText(sessionTitle, 60) : "";
  return summaryText(title ? `会话「${title}」：${summary}` : summary, 240);
}

/** 会话提醒 → 既有 PresenceExportItem：复用旧 kind，不回跳、不带 cwd/原始请求正文；带已脱敏的会话标题帮助主人识别事项。 */
function mapSessionAlert(alert: SessionAlert, now: number): PresenceExportItem | null {
  if (alert.status !== "active") return null;
  const readableId = safeId("session:", alert.id);
  const id = readableId ?? `session:${revision(["session-alert-id", alert.id]).slice(0, 32)}`;
  const kind: PresenceKind = alert.kind === "waiting_approval"
    ? "approval"
    : alert.kind === "waiting_answer"
      ? "question"
      : "attention";
  const title = SESSION_ALERT_TITLES[alert.kind];
  let rawSummary = "";
  switch (alert.kind) {
    case "waiting_approval": {
      const displayToolName = alert.toolName === "superfish_system_status"
        ? COMPANION_BUILTIN_SYSTEM_STATUS_DISPLAY_NAME
        : alert.toolName;
      rawSummary = alert.reason
        ? `工具「${displayToolName}」：${alert.reason}`
        : `工具「${displayToolName}」等待你确认`;
      break;
    }
    case "waiting_answer": {
      const first = alert.questions[0];
      const question = first?.question ?? "有一项问题需要你回答";
      const options = first && first.options.length > 0 ? `（选项：${first.options.join(" / ")}）` : "";
      const more = alert.questionCount > 1 ? ` 等 ${alert.questionCount} 个问题` : "";
      rawSummary = `${question}${options}${more}`;
      break;
    }
    case "error":
      rawSummary = `[${alert.error.code}] ${alert.error.message}`;
      break;
    case "interrupted":
      rawSummary = "本轮任务已中断";
      break;
    case "completed":
      rawSummary = "本轮任务已完成";
      break;
  }
  const summary = sessionAlertSummary(rawSummary, alert.title);
  const createdAt = new Date(Number.isFinite(alert.createdAt) ? alert.createdAt : now).toISOString();
  const dueAt = null;
  const expiresAt = null;
  // 核心 priority 越小越急；导出沿用旧的“大者优先”数值口径，故取 100 - priority。
  const priority = Math.max(0, Math.min(100, 100 - alert.priority));
  const sourceRevision = revision([
    kind, title, summary, priority, createdAt, dueAt, expiresAt, alert.id, alert.kind, alert.revision,
  ]);
  return Object.freeze({ id, kind, title, summary, sourceRevision, priority, createdAt, dueAt, expiresAt, openTarget: null });
}

function isoOrNull(value: unknown): string | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

function revision(fields: readonly unknown[]): string {
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex").slice(0, 32);
}

function safeId(prefix: string, raw: string): string | null {
  if (typeof raw !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(raw) || raw.length > 150) return null;
  const id = `${prefix}${raw}`;
  return ITEM_ID.test(id) ? id : null;
}

/**
 * Projects only human-owner, immediately deliverable attention in a still-pending state and due,
 * unfinished commitments. Silent/digest delivery and non-actionable kinds never become pet reminders.
 */
export interface PresenceProjectionOptions {
  /**
   * Phase II P4: optional open-ticket source called for each active session-alert item.
   * Returning a non-empty string adds `openTicket` to that item only. The callback is the
   * host's SessionOpenTicketStore wiring; absent means the pure projection stays ticket-free.
   */
  readonly openTicketFor?: (alert: SessionAlert, item: PresenceExportItem) => string | undefined;
  /**
   * Phase II P4-A1: optional answer-ticket source called for each active session-alert item.
   * Returning a non-empty string adds `answerTicket` + the exact question/option snapshot only
   * when the alert is the eligible single-question single-select waiting_answer shape.
   */
  readonly answerTicketFor?: (alert: SessionAlert, item: PresenceExportItem) => string | undefined;
}

export function projectPresenceFeed(
  feed: PresenceFeed,
  now = Date.now(),
  options: PresenceProjectionOptions = {},
): PresenceExportItem[] {
  const out = new Map<string, PresenceExportItem>();
  for (const row of feed.attention ?? []) {
    if (row.targetKind !== "human" || row.targetId !== "owner" || row.deliveryMode !== "immediate") continue;
    if (!PENDING_STATUSES.has(row.status)) continue;
    const title = ATTENTION_TITLES[row.kind];
    if (!title) continue;
    const id = safeId("attention:", row.attentionId);
    if (!id) continue;
    const expiresAt = isoOrNull(row.expiresAt);
    if (expiresAt !== null && Date.parse(expiresAt) <= now) continue;
    const summary = summaryText(row.reason, 240);
    const createdAt = isoOrNull(row.createdAt) ?? new Date(now).toISOString();
    const dueAt = isoOrNull(row.dueAt);
    const priority = Math.max(0, Math.min(100, Number.isFinite(row.priority) ? Math.trunc(row.priority) : 0));
    const kind: PresenceKind = row.kind === "approval" || row.kind === "review" ? "approval" : "attention";
    const sourceRevision = revision([kind, title, summary, priority, createdAt, dueAt, expiresAt]);
    out.set(id, Object.freeze({ id, kind, title, summary, sourceRevision, priority, createdAt, dueAt, expiresAt, openTarget: null }));
  }
  for (const record of feed.commitments ?? []) {
    if (record.kind !== "commitment" || record.done || record.dueAt === null || record.dueAt === undefined) continue;
    const dueAt = isoOrNull(record.dueAt);
    if (dueAt === null || Date.parse(dueAt) > now) continue;
    const id = safeId("commitment:", record.id);
    if (!id) continue;
    const kind: PresenceKind = "commitment";
    const title = "有一个约定到时间了";
    const summary = summaryText(record.text, 240);
    const createdAt = isoOrNull(record.createdAt) ?? new Date(now).toISOString();
    const priority = 80;
    const expiresAt = null;
    const sourceRevision = revision([kind, title, summary, priority, createdAt, dueAt, expiresAt]);
    out.set(id, Object.freeze({ id, kind, title, summary, sourceRevision, priority, createdAt, dueAt, expiresAt, openTarget: null }));
  }
  for (const alert of feed.sessionAlerts ?? []) {
    if (alert.status !== "active") continue;
    const item = mapSessionAlert(alert, now);
    if (!item) continue;
    let ticket: string | undefined;
    try {
      ticket = options.openTicketFor?.(alert, item);
    } catch {
      ticket = undefined;
    }
    let answerTicket: string | undefined;
    try {
      answerTicket = options.answerTicketFor?.(alert, item);
    } catch {
      answerTicket = undefined;
    }
    if (answerTicket && isSessionAnswerEligible(alert)) {
      const question = alert.questions[0]!;
      out.set(item.id, Object.freeze({
        ...item,
        ...(ticket ? { openTicket: ticket } : {}),
        answerTicket,
        answerQuestion: question.question,
        answerOptions: Object.freeze([...question.options]),
      }));
    } else {
      out.set(item.id, ticket ? Object.freeze({ ...item, openTicket: ticket }) : item);
    }
  }
  return [...out.values()];
}

interface StoredReceipts {
  readonly version: 1;
  readonly receipts: PresenceExportReceipt[];
}

/**
 * Loopback HTTP/SSE exporter consumed by the local desktop shell. Tokens, pairing details and
 * receipts are owner-private files under the instance's data directory, never in logs.
 */
export class DesktopPresenceExporter {
  private readonly opts: DesktopPresenceExportOptions;
  private readonly clock: () => number;
  private readonly log: (level: "info" | "warn", event: string, fields?: Record<string, unknown>) => void;
  private readonly host: "127.0.0.1" | "::1";
  private readonly requestedPort: number;
  private readonly maxEvents = 512;
  private readonly receipts = new Map<string, PresenceExportReceipt>();
  private readonly items = new Map<string, PresenceExportItem>();
  private readonly deltas: Delta[] = [];
  private readonly clients = new Map<ServerResponse, NodeJS.Timeout>();
  private readonly activeStreams = new Map<string, DesktopChatStreamHandle>();
  private readonly streamWriters = new Set<() => void>();
  private readonly streamPollIntervalMs: number;
  private readonly streamWriteTimeoutMs: number;
  private readonly instance: string;
  private readonly sessionOpenTickets: SessionOpenTicketStore | undefined;
  private readonly sessionOpenRateLimit: number;
  private readonly sessionOpenAttempts = new Map<string, { windowStart: number; count: number }>();
  private readonly sessionAnswerTickets: SessionAnswerTicketStore | undefined;
  private readonly sessionAnswerRateLimit: number;
  private readonly sessionAnswerAttempts = new Map<string, { windowStart: number; count: number }>();
  private readonly receiptFile: string;
  readonly tokenFile: string;
  readonly pairingFile: string;
  private http: Server | null = null;
  private timer: NodeJS.Timeout | null = null;
  private token = "";
  private sequence = 0;
  private baseUrl = "";
  private listening = false;

  constructor(opts: DesktopPresenceExportOptions) {
    this.opts = opts;
    this.clock = opts.now ?? Date.now;
    this.instance = opts.serverInstanceId ?? randomUUID();
    this.host = opts.host ?? "127.0.0.1";
    if (this.host !== "127.0.0.1" && this.host !== "::1") throw new Error("desktop presence exporter only binds loopback");
    this.requestedPort = opts.port ?? 0;
    if (!Number.isInteger(this.requestedPort) || this.requestedPort < 0 || this.requestedPort > 65535) throw new Error("invalid desktop presence port");
    const poll = opts.pollIntervalMs ?? 1000;
    if (!Number.isFinite(poll) || poll < 20) throw new Error("desktop presence poll interval must be at least 20 ms");
    const streamPoll = opts.streamPollIntervalMs ?? DESKTOP_STREAM_DEFAULT_POLL_MS;
    if (typeof streamPoll !== "number" || !Number.isFinite(streamPoll) || streamPoll < 1) {
      throw new Error("desktop stream poll interval must be at least 1 ms");
    }
    this.streamPollIntervalMs = streamPoll;
    const streamWriteTimeout = opts.streamWriteTimeoutMs ?? DESKTOP_STREAM_DEFAULT_WRITE_TIMEOUT_MS;
    if (typeof streamWriteTimeout !== "number" || !Number.isFinite(streamWriteTimeout) || streamWriteTimeout < 1) {
      throw new Error("desktop stream write timeout must be at least 1 ms");
    }
    this.streamWriteTimeoutMs = streamWriteTimeout;
    this.sessionOpenTickets = opts.sessionOpenTickets;
    const sessionOpenLimit = opts.sessionOpenRateLimitPerMinute ?? 10;
    this.sessionOpenRateLimit = Number.isFinite(sessionOpenLimit) && sessionOpenLimit >= 1 ? Math.floor(sessionOpenLimit) : 10;
    this.sessionAnswerTickets = opts.sessionAnswerTickets;
    const sessionAnswerLimit = opts.sessionAnswerRateLimitPerMinute ?? 10;
    this.sessionAnswerRateLimit = Number.isFinite(sessionAnswerLimit) && sessionAnswerLimit >= 1 ? Math.floor(sessionAnswerLimit) : 10;
    this.log = opts.log ?? (() => {});
    mkdirSync(opts.stateDirectory, { recursive: true });
    this.tokenFile = join(opts.stateDirectory, "presence-token");
    this.pairingFile = join(opts.stateDirectory, "pairing.json");
    this.receiptFile = join(opts.stateDirectory, "receipts.json");
    this.loadReceipts();
  }

  get address(): { readonly baseUrl: string; readonly host: string; readonly port: number } | null {
    if (!this.listening || !this.http) return null;
    const info = this.http.address() as AddressInfo;
    return { baseUrl: this.baseUrl, host: this.host, port: info.port };
  }

  /** Snapshot serverInstanceId; a ticket minted by this exporter is bound to it. */
  get serverInstanceId(): string {
    return this.instance;
  }

  async start(): Promise<{ readonly baseUrl: string; readonly host: string; readonly port: number }> {
    if (this.listening) throw new Error("desktop presence exporter is already listening");
    this.token = this.resolveToken();
    this.refresh();
    const server = createServer((req, res) => { void this.handle(req, res).catch((error) => {
      this.log("warn", "desktop-presence-request-failed", { error: logErrorText(error) });
      if (!res.headersSent) this.reply(res, 500, { ok: false, error: { code: "INTERNAL", message: "exporter failure" } });
      else res.end();
    }); });
    server.on("clientError", (_error, socket: Socket) => socket.destroy());
    this.http = server;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.requestedPort, this.host, () => { server.off("error", reject); resolve(); });
    });
    this.listening = true;
    const port = (server.address() as AddressInfo).port;
    this.baseUrl = `http://${this.host === "::1" ? "[::1]" : this.host}:${port}`;
    this.timer = setInterval(() => this.refresh(), this.opts.pollIntervalMs ?? 1000);
    this.timer.unref();
    this.writePrivate(this.pairingFile, `${JSON.stringify({
      version: 1, protocolVersion: 1, baseUrl: this.baseUrl, token: this.token, clientId: DESKTOP_PRESENCE_CLIENT_ID,
    }, null, 2)}\n`);
    return this.address!;
  }

  async stop(): Promise<void> {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    const writers = [...this.streamWriters];
    this.streamWriters.clear();
    for (const stopWriting of writers) stopWriting();
    this.activeStreams.clear();
    for (const [res, heartbeat] of this.clients) { clearInterval(heartbeat); res.end(); }
    this.clients.clear();
    const server = this.http;
    this.http = null;
    this.listening = false;
    if (!server) return;
    await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections?.(); });
  }

  /** Re-reads the authoritative source and emits only genuine display changes. */
  refresh(): void {
    let next: Map<string, PresenceExportItem>;
    try {
      const projection = (this.sessionOpenTickets || this.sessionAnswerTickets)
        ? {
            ...(this.sessionOpenTickets
              ? { openTicketFor: (alert: SessionAlert, item: PresenceExportItem): string | undefined =>
                  this.sessionOpenTicketFor(alert, item) }
              : {}),
            ...(this.sessionAnswerTickets
              ? { answerTicketFor: (alert: SessionAlert, item: PresenceExportItem): string | undefined =>
                  this.sessionAnswerTicketFor(alert, item) }
              : {}),
          }
        : undefined;
      next = new Map(projectPresenceFeed(this.opts.feed(), this.clock(), projection).map((item) => [item.id, item]));
    } catch (error) {
      this.log("warn", "desktop-presence-source-failed", { error: logErrorText(error) });
      return;
    }
    for (const id of [...this.items.keys()]) {
      if (next.has(id)) continue;
      this.items.delete(id);
      this.emit({ type: "remove", sequence: ++this.sequence, id });
    }
    for (const [id, item] of next) {
      if (this.items.has(id) && JSON.stringify(this.items.get(id)) === JSON.stringify(item)) continue;
      this.items.set(id, item);
      this.emit({ type: "upsert", sequence: ++this.sequence, item });
    }
  }

  /**
   * Phase II P4 ticket for one presence item: only an ACTIVE session alert with a safe host
   * session id gets one. The slot is `alertId:revision`, so ordinary refreshes keep the same
   * ticket (byte-stable snapshot) until the store renews it near expiry.
   */
  private sessionOpenTicketFor(alert: SessionAlert, item: PresenceExportItem): string | undefined {
    const store = this.sessionOpenTickets;
    if (!store || alert.status !== "active" || !isSafeHostSessionId(alert.sessionId)) return undefined;
    const lease = store.issueForSlot(`session-open:${alert.id}:${alert.revision}`, {
      sessionId: alert.sessionId,
      alertId: alert.id,
      alertRevision: alert.revision,
      sourceRevision: item.sourceRevision,
      clientId: DESKTOP_PRESENCE_CLIENT_ID,
    });
    return lease.ticket;
  }

  /**
   * Phase II P4-A1 ticket for one presence item: only the eligible single-question
   * single-select waiting_answer shape (see isSessionAnswerEligible) gets one. The slot is
   * alertId:revision:digest so ordinary refreshes keep the same ticket (byte-stable) until
   * the store renews it near expiry.
   */
  private sessionAnswerTicketFor(alert: SessionAlert, item: PresenceExportItem): string | undefined {
    const store = this.sessionAnswerTickets;
    if (!store || !isSessionAnswerEligible(alert)) return undefined;
    const input = sessionAnswerIssueInputForAlert(alert, item.sourceRevision, DESKTOP_PRESENCE_CLIENT_ID);
    if (!input) return undefined;
    const lease = store.issueForSlot(`session-answer:${alert.id}:${alert.revision}:${input.questionDigest}`, input);
    return lease.ticket;
  }

  private emit(delta: Delta): void {
    this.deltas.push(delta);
    while (this.deltas.length > this.maxEvents) this.deltas.shift();
    for (const res of this.clients.keys()) {
      if (!res.writableEnded) this.sse(res, delta.type, delta.sequence, delta);
    }
  }

  private snapshot(): PresenceSnapshot {
    return { protocolVersion: 1, serverInstanceId: this.instance, sequence: this.sequence, generatedAt: nowIso(this.clock), items: [...this.items.values()] };
  }

  private resolveToken(): string {
    if (typeof this.opts.token === "string" && this.opts.token.length >= 32) return this.opts.token;
    if (existsSync(this.tokenFile)) {
      const persisted = readFileSync(this.tokenFile, "utf8").trim();
      if (persisted.length >= 32) return persisted;
    }
    const token = randomBytes(32).toString("base64url");
    this.writePrivate(this.tokenFile, `${token}\n`);
    return token;
  }

  private writePrivate(path: string, content: string): void {
    const temp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    writeFileSync(temp, content, { encoding: "utf8", mode: 0o600 });
    renameSync(temp, path);
  }

  private loadReceipts(): void {
    if (!existsSync(this.receiptFile)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.receiptFile, "utf8")) as Partial<StoredReceipts>;
      if (parsed.version !== 1 || !Array.isArray(parsed.receipts)) throw new Error("unsupported receipt store");
      for (const receipt of parsed.receipts) {
        if (typeof receipt?.receiptId !== "string" || this.receipts.has(receipt.receiptId)) throw new Error("duplicate or invalid receipt");
        this.receipts.set(receipt.receiptId, Object.freeze({ ...receipt }));
      }
    } catch (error) {
      this.log("warn", "desktop-presence-receipts-ignored", { error: logErrorText(error) });
      this.receipts.clear();
    }
  }

  private saveReceipts(): void {
    const data: StoredReceipts = { version: 1, receipts: [...this.receipts.values()] };
    this.writePrivate(this.receiptFile, `${JSON.stringify(data, null, 2)}\n`);
  }

  private authorized(req: IncomingMessage): boolean {
    const header = req.headers.authorization;
    if (typeof header !== "string" || !header.startsWith("Bearer ")) return false;
    const got = Buffer.from(header.slice(7), "utf8");
    const want = Buffer.from(this.token, "utf8");
    return got.length === want.length && timingSafeEqual(got, want);
  }

  private reply(res: ServerResponse, status: number, value: unknown): void {
    const body = JSON.stringify(value);
    res.statusCode = status;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Content-Length", Buffer.byteLength(body));
    res.end(body);
  }

  private failure(res: ServerResponse, status: number, code: string, message: string): void {
    const safeMessage = plain(redactPresenceText(message), 500) || "request failed";
    this.reply(res, status, { ok: false, error: { code, message: safeMessage } });
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    const url = new URL(req.url ?? "/", "http://loopback.invalid");
    // Gate0: tool-carrier administration is not part of the desktop pairing HTTP surface.
    // Every method, with a valid/missing/incorrect Bearer, is rejected here before auth and
    // without touching the request body, carrier service, or any database/authorization state.
    if (url.pathname === "/v1/carrier" || url.pathname.startsWith("/v1/carrier/")) {
      return this.failure(res, 404, "NOT_FOUND", "unknown route");
    }
    // Gate1 P1-1b: the desktop-pairing proposal write path is retired. Every method, with a
    // valid/missing/incorrect Bearer, is answered here before auth and without reading the request
    // body, calling any host callback, or touching any database. Proposal decisions belong to the
    // trusted SuperFish homepage owner session.
    if (url.pathname === "/v1/chat/proposal") {
      return this.failure(res, 410, "DESKTOP_PROPOSAL_WRITE_RETIRED", "桌宠配对桥已停用提案确认，请到 SuperFish 主页确认或忽略。");
    }
    // Phase II P4: the one-time session-open redemption endpoint is the only presence route with
    // the browser-trust fence. Host and (when attached) Origin must be this loopback listener and
    // a cross-site fetch marker is refused before the body is read or any state is touched.
    if (url.pathname === "/v1/session-open" || url.pathname.startsWith("/v1/session-open/")) {
      if (!this.sessionOpenRequestTrusted(req)) return this.failure(res, 403, "FORBIDDEN_ORIGIN", "request source is not trusted");
      if (!this.authorized(req)) {
        res.setHeader("WWW-Authenticate", "Bearer");
        return this.failure(res, 401, "UNAUTHORIZED", "missing or invalid token");
      }
      if (req.method === "POST" && url.pathname === "/v1/session-open") return await this.receiveSessionOpen(req, res);
      return this.failure(res, 404, "NOT_FOUND", "unknown route");
    }
    // Phase II P4-A1: the one-time session-answer route has the same browser-trust fence and
    // pairing Bearer as session-open; it is a different store and never reuses its ticket.
    if (url.pathname === "/v1/session-answer" || url.pathname.startsWith("/v1/session-answer/")) {
      if (!this.sessionOpenRequestTrusted(req)) return this.failure(res, 403, "FORBIDDEN_ORIGIN", "request source is not trusted");
      if (!this.authorized(req)) {
        res.setHeader("WWW-Authenticate", "Bearer");
        return this.failure(res, 401, "UNAUTHORIZED", "missing or invalid token");
      }
      if (req.method === "POST" && url.pathname === "/v1/session-answer") return await this.receiveSessionAnswer(req, res);
      return this.failure(res, 404, "NOT_FOUND", "unknown route");
    }
    if (!this.authorized(req)) {
      res.setHeader("WWW-Authenticate", "Bearer");
      return this.failure(res, 401, "UNAUTHORIZED", "missing or invalid token");
    }
    if (req.method === "GET" && url.pathname === "/v1/snapshot") return this.reply(res, 200, this.snapshot());
    if (req.method === "GET" && url.pathname === "/v1/events") return this.events(req, res, url);
    if (req.method === "POST" && url.pathname === "/v1/chat") return await this.receiveChat(req, res);
    if (req.method === "POST" && url.pathname === "/v1/chat/stream") return await this.receiveChatStream(req, res);
    if (req.method === "GET" && url.pathname.startsWith("/v1/chat/stream/")) {
      return await this.resumeChatStreamRequest(req, res, url);
    }
    if (req.method === "POST" && url.pathname === "/v1/chat/cancel") return await this.receiveChatCancel(req, res);
    if (req.method === "GET" && url.pathname === "/v1/receipts") {
      const clientId = url.searchParams.get("clientId") ?? "";
      if (!ITEM_ID.test(clientId)) return this.failure(res, 400, "INVALID_ID", "invalid clientId");
      return this.reply(res, 200, { ok: true, receipts: [...this.receipts.values()].filter((r) => r.clientId === clientId) });
    }
    if (req.method === "POST" && url.pathname === "/v1/receipts") return await this.receiveReceipt(req, res);
    return this.failure(res, 404, "NOT_FOUND", "unknown route");
  }

  /**
   * Browser-trust fence for POST /v1/session-open only (same policy as DSH's
   * `isTrustedApiRequest`): Host must name this loopback listener; an attached Origin must be
   * exactly this authority and `sec-fetch-site: cross-site` is always refused. Non-browser
   * callers without an Origin pass via the Host fence, exactly like DSH routes.
   */
  private sessionOpenRequestTrusted(req: IncomingMessage): boolean {
    const address = this.address;
    if (!address) return false;
    const hostHeader = req.headers.host;
    if (typeof hostHeader !== "string" || hostHeader.length === 0 || hostHeader.length > 255) return false;
    let hostUrl: URL;
    try {
      hostUrl = new URL(`http://${hostHeader}`);
    } catch {
      return false;
    }
    if (hostUrl.username !== "" || hostUrl.password !== "" || hostUrl.pathname !== "/" || hostUrl.search !== "" || hostUrl.hash !== "") {
      return false;
    }
    if (hostUrl.hostname !== "127.0.0.1" && hostUrl.hostname !== "[::1]" && hostUrl.hostname !== "localhost") return false;
    if (hostUrl.port !== String(address.port)) return false;
    if (req.headers["sec-fetch-site"] === "cross-site") return false;
    const origin = req.headers.origin;
    if (origin === undefined) return true;
    try {
      const originUrl = new URL(origin);
      if (originUrl.protocol !== "http:" && originUrl.protocol !== "https:") return false;
      return originUrl.host === hostUrl.host;
    } catch {
      return false;
    }
  }

  /** Fixed-window per-clientId throttle for the redemption endpoint (default 10/min). */
  private allowSessionOpenAttempt(clientId: string): boolean {
    const now = this.clock();
    const current = this.sessionOpenAttempts.get(clientId);
    if (!current || now - current.windowStart >= 60_000 || current.windowStart > now) {
      this.sessionOpenAttempts.set(clientId, { windowStart: now, count: 1 });
      return this.sessionOpenRateLimit >= 1;
    }
    if (current.count >= this.sessionOpenRateLimit) return false;
    current.count += 1;
    return true;
  }

  /** Fixed-window per-clientId throttle for the answer endpoint (default 10/min). */
  private allowSessionAnswerAttempt(clientId: string): boolean {
    const now = this.clock();
    const current = this.sessionAnswerAttempts.get(clientId);
    if (!current || now - current.windowStart >= 60_000 || current.windowStart > now) {
      this.sessionAnswerAttempts.set(clientId, { windowStart: now, count: 1 });
      return this.sessionAnswerRateLimit >= 1;
    }
    if (current.count >= this.sessionAnswerRateLimit) return false;
    current.count += 1;
    return true;
  }

  /**
   * Phase II P4 POST /v1/session-open. Strict body: exactly `{ticket, clientId, nonce}` and no
   * other key. The only successful answer is `{ok:true,requestId,status}` — never the session id,
   * the ticket or any free text. Errors are fixed codes; the ticket never appears in a log or
   * response message. No session state, database row or model call is involved.
   */
  private async receiveSessionOpen(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const store = this.sessionOpenTickets;
    if (!store) return this.failure(res, 404, "NOT_FOUND", "unknown route");
    let raw = "";
    for await (const chunk of req) {
      raw += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
      if (Buffer.byteLength(raw) > 2 * 1024) return this.failure(res, 413, "BODY_TOO_LARGE", "session-open request body too large");
    }
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      return this.failure(res, 400, "BAD_REQUEST", "body must be JSON");
    }
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      return this.failure(res, 400, "BAD_REQUEST", "body must be an object");
    }
    const body = value as Record<string, unknown>;
    const keys = Object.keys(body);
    if (keys.length !== 3 || !keys.includes("ticket") || !keys.includes("clientId") || !keys.includes("nonce")) {
      return this.failure(res, 400, "BAD_REQUEST", "body must contain exactly ticket, clientId, nonce");
    }
    const { ticket, clientId, nonce } = body;
    if (typeof ticket !== "string" || ticket.length < 16 || ticket.length > 128 || !/^[A-Za-z0-9_-]+$/.test(ticket)) {
      return this.failure(res, 400, "BAD_REQUEST", "invalid ticket");
    }
    if (typeof clientId !== "string" || !ITEM_ID.test(clientId)) {
      return this.failure(res, 400, "BAD_REQUEST", "invalid clientId");
    }
    if (typeof nonce !== "string" || !SESSION_OPEN_NONCE_RE.test(nonce)) {
      return this.failure(res, 400, "BAD_REQUEST", "invalid nonce");
    }
    if (!this.allowSessionOpenAttempt(clientId)) return this.failure(res, 429, "RATE_LIMITED", "too many session-open attempts");
    const result = store.redeem({ ticket, clientId, nonce });
    if (result.ok) return this.reply(res, 202, { ok: true, requestId: result.requestId, status: result.status });
    switch (result.code) {
      case "TICKET_UNKNOWN":
        return this.failure(res, 404, "TICKET_UNKNOWN", "会话打开票据无效。");
      case "TICKET_EXPIRED":
        return this.failure(res, 410, "TICKET_EXPIRED", "会话打开票据已过期。");
      case "TICKET_USED":
        return this.failure(res, 409, "TICKET_USED", "会话打开票据已使用。");
      case "CLIENT_MISMATCH":
        return this.failure(res, 403, "CLIENT_MISMATCH", "会话打开票据不属于该客户端。");
      case "STALE_REVISION":
        return this.failure(res, 409, "STALE_REVISION", "该会话提醒已更新，请重新打开提醒。");
      case "SESSION_ARCHIVED":
        return this.failure(res, 409, "SESSION_ARCHIVED", "该会话已归档。");
      case "QUEUE_FULL":
        return this.failure(res, 503, "QUEUE_FULL", "待处理的打开请求过多，请稍后再试。");
    }
  }

  /**
   * Phase II P4-A1 POST /v1/session-answer. Strict body: exactly `{ticket, clientId, nonce,
   * choice}`. `choice` is an index into the ticket's own option snapshot (the host takes the
   * label; the caller never sends text). Success is `{ok:true,requestId,duplicate}` — never
   * the ticket, question text, session id or any free text. No session state, DB or model.
   */
  private async receiveSessionAnswer(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const store = this.sessionAnswerTickets;
    if (!store) return this.failure(res, 404, "NOT_FOUND", "unknown route");
    let raw = "";
    for await (const chunk of req) {
      raw += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
      if (Buffer.byteLength(raw) > 2 * 1024) return this.failure(res, 413, "BODY_TOO_LARGE", "session-answer request body too large");
    }
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      return this.failure(res, 400, "BAD_REQUEST", "body must be JSON");
    }
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      return this.failure(res, 400, "BAD_REQUEST", "body must be an object");
    }
    const body = value as Record<string, unknown>;
    const keys = Object.keys(body);
    if (
      keys.length !== 4
      || !keys.includes("ticket")
      || !keys.includes("clientId")
      || !keys.includes("nonce")
      || !keys.includes("choice")
    ) {
      return this.failure(res, 400, "BAD_REQUEST", "body must contain exactly ticket, clientId, nonce, choice");
    }
    const { ticket, clientId, nonce, choice } = body;
    if (typeof ticket !== "string" || ticket.length < 16 || ticket.length > 128 || !/^[A-Za-z0-9_-]+$/.test(ticket)) {
      return this.failure(res, 400, "BAD_REQUEST", "invalid ticket");
    }
    if (typeof clientId !== "string" || !ITEM_ID.test(clientId)) {
      return this.failure(res, 400, "BAD_REQUEST", "invalid clientId");
    }
    if (typeof nonce !== "string" || !SESSION_ANSWER_NONCE_RE.test(nonce)) {
      return this.failure(res, 400, "BAD_REQUEST", "invalid nonce");
    }
    if (typeof choice !== "number" || !Number.isInteger(choice) || choice < 0 || choice > 11) {
      return this.failure(res, 400, "BAD_REQUEST", "invalid choice");
    }
    if (!this.allowSessionAnswerAttempt(clientId)) return this.failure(res, 429, "RATE_LIMITED", "too many session-answer attempts");
    const result = store.redeem({ ticket, clientId, nonce, choice });
    if (result.ok) return this.reply(res, 202, { ok: true, requestId: result.requestId, duplicate: result.duplicate });
    switch (result.code) {
      case "TICKET_UNKNOWN":
        return this.failure(res, 404, "TICKET_UNKNOWN", "会话回答票据无效。");
      case "TICKET_EXPIRED":
        return this.failure(res, 410, "TICKET_EXPIRED", "会话回答票据已过期。");
      case "TICKET_USED":
        return this.failure(res, 409, "TICKET_USED", "会话回答票据已使用。");
      case "CLIENT_MISMATCH":
        return this.failure(res, 403, "CLIENT_MISMATCH", "会话回答票据不属于该客户端。");
      case "STALE_REVISION":
        return this.failure(res, 409, "STALE_REVISION", "该会话提醒已更新，请重新回答。");
      case "CHOICE_INVALID":
        return this.failure(res, 400, "CHOICE_INVALID", "选项无效。");
      case "ANSWER_UNAVAILABLE":
        return this.failure(res, 409, "ANSWER_UNAVAILABLE", "该问题现在不能通过桌宠回答，请在主窗口处理。");
    }
  }

  private events(req: IncomingMessage, res: ServerResponse, url: URL): void {
    this.refresh();
    const rawSince = req.headers["last-event-id"] ?? url.searchParams.get("since");
    let since: number | null = null;
    if (rawSince !== undefined && rawSince !== null && rawSince !== "") {
      if (typeof rawSince !== "string" || !/^\d+$/.test(rawSince) || !Number.isSafeInteger(Number(rawSince))) {
        return this.failure(res, 400, "INVALID_SEQUENCE", "since must be a non-negative integer");
      }
      since = Number(rawSince);
    }
    const instance = url.searchParams.get("instance");
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8", "Connection": "keep-alive", "Cache-Control": "no-store", "X-Accel-Buffering": "no",
    });
    res.write(": connected\n\n");
    const oldest = this.deltas.length > 0 ? this.deltas[0]!.sequence - 1 : this.sequence;
    const foreign = instance !== null && instance !== this.instance;
    if (foreign || since === null || since > this.sequence || since < oldest) {
      this.sse(res, "snapshot", this.sequence, this.snapshot());
    } else {
      for (const delta of this.deltas) if (delta.sequence > since) this.sse(res, delta.type, delta.sequence, delta);
    }
    const heartbeat = setInterval(() => { if (!res.writableEnded) res.write(`: heartbeat ${this.clock()}\n\n`); }, 15_000);
    heartbeat.unref();
    this.clients.set(res, heartbeat);
    const cleanup = () => {
      const held = this.clients.get(res);
      if (held) clearInterval(held);
      this.clients.delete(res);
    };
    req.on("close", cleanup);
    res.on("close", cleanup);
  }

  private sse(res: ServerResponse, event: string, id: number, value: unknown): void {
    res.write(`event: ${event}\nid: ${id}\ndata: ${JSON.stringify(value)}\n\n`);
  }

  private async receiveReceipt(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let raw = "";
    for await (const chunk of req) {
      raw += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
      if (Buffer.byteLength(raw) > 16 * 1024) return this.failure(res, 413, "BODY_TOO_LARGE", "request body too large");
    }
    let body: Record<string, unknown>;
    try { body = JSON.parse(raw) as Record<string, unknown>; } catch { return this.failure(res, 400, "INVALID_JSON", "body must be JSON"); }
    if (typeof body !== "object" || body === null || Array.isArray(body)) return this.failure(res, 400, "INVALID_RECEIPT", "body must be an object");
    const receiptId = body.receiptId;
    const clientId = body.clientId;
    const itemId = body.itemId;
    const itemRevision = body.itemRevision;
    const action = body.action;
    if (typeof receiptId !== "string" || !RECEIPT_ID.test(receiptId) || typeof clientId !== "string" || !ITEM_ID.test(clientId)
      || typeof itemId !== "string" || !ITEM_ID.test(itemId) || typeof itemRevision !== "string" || !REVISION.test(itemRevision)
      || (action !== "shown" && action !== "dismissed")) return this.failure(res, 400, "INVALID_RECEIPT", "receipt fields are invalid");
    this.refresh();
    const existing = this.receipts.get(receiptId);
    if (existing) {
      if (existing.clientId === clientId && existing.itemId === itemId && existing.itemRevision === itemRevision && existing.action === action) {
        return this.reply(res, 200, { ok: true, duplicate: true, receipt: existing });
      }
      return this.failure(res, 400, "RECEIPT_ID_REUSED", "receiptId belongs to another receipt");
    }
    const current = this.items.get(itemId);
    if (!current) return this.failure(res, 400, "ITEM_NOT_FOUND", "item is not in the current projection");
    if (current.sourceRevision !== itemRevision) return this.failure(res, 400, "STALE_REVISION", "item revision does not match display");
    const receipt: PresenceExportReceipt = Object.freeze({ receiptId, clientId, itemId, itemRevision, action, receivedAt: nowIso(this.clock) });
    this.receipts.set(receiptId, receipt);
    this.saveReceipts();
    return this.reply(res, 200, { ok: true, duplicate: false, receipt });
  }

  /**
   * Runs one turn in SuperFish's owner-only conversation service. The host owns model selection,
   * memory and persistence; this transport never falls back to a Coopanion/Cortico model endpoint.
   */
  private async receiveChat(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const abort = new AbortController();
    const onClose = () => { if (!res.writableEnded) abort.abort(); };
    res.on("close", onClose);
    try {
      let raw = "";
      for await (const chunk of req) {
        raw += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
        if (Buffer.byteLength(raw) > 64 * 1024) return this.failure(res, 413, "BODY_TOO_LARGE", "对话请求过大");
      }
      let body: unknown;
      try { body = JSON.parse(raw); } catch { throw new DesktopChatError(400, "INVALID_JSON", "请求正文必须是 JSON"); }
      const input = parseDesktopChatRequest(body);
      if (!this.opts.chat) throw new DesktopChatError(503, "CHAT_UNAVAILABLE", "SuperFish 对话服务尚未连接");
      let turn: unknown;
      try {
        turn = await this.opts.chat(input, abort.signal);
      } catch (error) {
        if (error instanceof DesktopChatError) throw error;
        if (abort.signal.aborted) throw new DesktopChatError(499, "ABORTED", "对话请求已取消");
        this.log("warn", "desktop-presence-chat-failed", { error: logErrorText(error) });
        throw new DesktopChatError(502, "CHAT_UNAVAILABLE", "SuperFish 暂时无法回答，请稍后再试");
      }
      if (abort.signal.aborted || res.writableEnded) return;
      return this.reply(res, 200, { ok: true, turn });
    } catch (error) {
      if (res.headersSent) { res.end(); return; }
      if (error instanceof DesktopChatError) {
        if (error.status === 499) { return this.failure(res, 499, error.code, error.message); }
        return this.failure(res, error.status, error.code, error.message);
      }
      throw error;
    } finally {
      res.off("close", onClose);
    }
  }

  private streamErrorFor(error: unknown, scope: "stream" | "cancel"): DesktopChatError {
    if (error instanceof DesktopChatError) return error;
    const code = codedError(error);
    const allowed = code !== null
      && (scope === "stream" ? DESKTOP_STREAM_HTTP_CODES.has(code) : DESKTOP_STREAM_CANCEL_CODES.has(code));
    if (code !== null && allowed) {
      const entry = DESKTOP_STREAM_HTTP_ERRORS[code]!;
      return new DesktopChatError(entry.status, code, entry.message);
    }
    const fallbackCode = scope === "stream" ? "STREAM_UNAVAILABLE" : "CANCEL_UNAVAILABLE";
    const fallback = DESKTOP_STREAM_HTTP_ERRORS[fallbackCode]!;
    return new DesktopChatError(fallback.status, fallbackCode, fallback.message);
  }

  private acceptStreamHandle(raw: unknown, expectedAttemptId: string | null): DesktopChatStreamHandle | null {
    if (typeof raw !== "object" || raw === null) return null;
    const candidate = raw as Record<string, unknown>;
    const attemptId = candidate.attemptId;
    if (typeof attemptId !== "string" || !DESKTOP_STREAM_ATTEMPT_ID.test(attemptId)) return null;
    if (expectedAttemptId !== null && attemptId !== expectedAttemptId) return null;
    if (typeof candidate.readSince !== "function") return null;
    if (candidate.cancel !== undefined && typeof candidate.cancel !== "function") return null;
    if (candidate.close !== undefined && typeof candidate.close !== "function") return null;
    const done = candidate.done;
    if (done !== undefined
      && (typeof done !== "object" || done === null || typeof (done as { then?: unknown }).then !== "function")) return null;
    return raw as DesktopChatStreamHandle;
  }

  private registerActiveStream(handle: DesktopChatStreamHandle): void {
    const attemptId = handle.attemptId;
    if (!this.activeStreams.has(attemptId) && this.activeStreams.size >= DESKTOP_STREAM_MAX_ACTIVE_HANDLES) {
      const oldest = this.activeStreams.keys().next().value;
      if (typeof oldest === "string") this.activeStreams.delete(oldest);
    }
    this.activeStreams.set(attemptId, handle);
    const done = handle.done;
    if (done) {
      const retire = () => {
        if (this.activeStreams.get(attemptId) === handle) this.activeStreams.delete(attemptId);
      };
      void Promise.resolve(done).then(retire, retire);
    }
  }

  private retireActiveStream(attemptId: string): void {
    this.activeStreams.delete(attemptId);
  }

  private closeStreamHandle(handle: DesktopChatStreamHandle): void {
    try {
      handle.close?.();
    } catch (error) {
      this.log("warn", "desktop-presence-chat-stream-close-failed", { error: logErrorText(error) });
    }
  }

  private async readDesktopJson(req: IncomingMessage, limit: number, tooLargeMessage: string): Promise<unknown> {
    let raw = "";
    for await (const chunk of req) {
      raw += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
      if (Buffer.byteLength(raw) > limit) throw new DesktopChatError(413, "BODY_TOO_LARGE", tooLargeMessage);
    }
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      throw new DesktopChatError(400, "INVALID_JSON", "请求正文必须是 JSON");
    }
  }

  /** Validates the first page BEFORE any 200/NDJSON header is committed, so gap/expiry is a clean 409. */
  private async readInitialStreamBatch(handle: DesktopChatStreamHandle, afterSeq: number): Promise<PreparedDesktopStreamBatch> {
    let raw: unknown;
    try {
      raw = await handle.readSince(afterSeq, DESKTOP_STREAM_READ_BATCH);
    } catch (error) {
      this.log("warn", "desktop-presence-chat-stream-read-failed", { error: logErrorText(error) });
      throw this.streamErrorFor(error, "stream");
    }
    const read = normalizeDesktopStreamRead(raw);
    if (read === null) {
      this.log("warn", "desktop-presence-chat-stream-invalid", { reason: "invalid-read-result" });
      throw new DesktopChatError(502, "STREAM_UNAVAILABLE", DESKTOP_STREAM_HTTP_ERRORS.STREAM_UNAVAILABLE!.message);
    }
    if (read.gap !== null) throw initialGapError(read.gap);
    const batch = buildDesktopStreamBatch(read.events, afterSeq);
    if (batch === null) {
      this.log("warn", "desktop-presence-chat-stream-invalid", { reason: "invalid-event-batch" });
      throw new DesktopChatError(502, "STREAM_UNAVAILABLE", DESKTOP_STREAM_HTTP_ERRORS.STREAM_UNAVAILABLE!.message);
    }
    return { ...batch, terminal: read.terminal };
  }

  /**
   * Writes validated events as NDJSON, polling the host reader for more until a terminal session
   * has no further events to drain. Client disconnect only stops this writer; the handle's reader
   * is closed but the turn is never cancelled here. A slow socket is destroyed after the bounded
   * drain timeout. After headers, failures become one safe `stream-error` frame, never a fake final.
   */
  private async serveChatStream(
    res: ServerResponse,
    handle: DesktopChatStreamHandle,
    attemptId: string,
    prepared: PreparedDesktopStreamBatch,
  ): Promise<void> {
    let stopped = false;
    let pollTimer: NodeJS.Timeout | null = null;
    const stopWaiters = new Set<() => void>();
    const stopWriter = () => {
      if (stopped) return;
      stopped = true;
      if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
      for (const wake of [...stopWaiters]) wake();
      stopWaiters.clear();
    };
    const onClose = () => { if (!res.writableEnded) stopWriter(); };
    res.on("close", onClose);
    this.streamWriters.add(stopWriter);
    const sleep = (ms: number): Promise<void> => new Promise((resolve) => {
      if (stopped || res.destroyed || res.writableEnded) { resolve(); return; }
      const wake = () => {
        if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
        stopWaiters.delete(wake);
        resolve();
      };
      stopWaiters.add(wake);
      pollTimer = setTimeout(() => { pollTimer = null; stopWaiters.delete(wake); resolve(); }, ms);
      pollTimer.unref?.();
    });
    const writeFrame = async (frame: DesktopChatStreamFrame): Promise<boolean> => {
      if (stopped || res.destroyed || res.writableEnded) return false;
      let ok: boolean;
      try {
        ok = res.write(`${JSON.stringify(frame)}\n`);
      } catch {
        return false;
      }
      if (ok) return true;
      return await new Promise<boolean>((resolve) => {
        let settled = false;
        let timeout: NodeJS.Timeout | null = null;
        function finish(value: boolean): void {
          if (settled) return;
          settled = true;
          if (timeout) clearTimeout(timeout);
          res.off("drain", onDrain);
          res.off("close", onClosed);
          res.off("error", onClosed);
          stopWaiters.delete(cancel);
          resolve(value);
        }
        function cancel(): void { finish(false); }
        function onDrain(): void { finish(true); }
        function onClosed(): void { finish(false); }
        stopWaiters.add(cancel);
        timeout = setTimeout(() => {
          finish(false);
          if (!res.destroyed) res.destroy();
        }, this.streamWriteTimeoutMs);
        timeout.unref?.();
        res.once("drain", onDrain);
        res.once("close", onClosed);
        res.once("error", onClosed);
        if (stopped || res.destroyed) finish(false);
      });
    };
    const endStream = (): void => {
      if (res.writableEnded || res.destroyed) return;
      try { res.end(); } catch { /* best effort */ }
    };
    const emitStreamError = async (code: DesktopChatStreamErrorCode): Promise<void> => {
      await writeFrame({ type: "stream-error", attemptId, code });
      endStream();
    };
    let cursor = prepared.nextSeq;
    let terminal = prepared.terminal;
    let events: ReadonlyArray<Record<string, unknown>> = prepared.events;
    try {
      res.writeHead(200, {
        "Content-Type": "application/x-ndjson; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Accel-Buffering": "no",
      });
      res.flushHeaders?.();
      for (;;) {
        for (const event of events) {
          const ok = await writeFrame({ type: "event", attemptId, event: event as DesktopChatStreamWireEvent });
          if (!ok || stopped) return;
        }
        if (stopped) return;
        if (terminal && events.length === 0) {
          this.retireActiveStream(attemptId);
          endStream();
          return;
        }
        if (events.length === 0) {
          await sleep(this.streamPollIntervalMs);
          if (stopped) return;
        }
        let rawRead: unknown;
        try {
          rawRead = await handle.readSince(cursor, DESKTOP_STREAM_READ_BATCH);
        } catch (error) {
          if (stopped) return;
          this.log("warn", "desktop-presence-chat-stream-read-failed", { error: logErrorText(error) });
          await emitStreamError(liveStreamErrorCode(error));
          return;
        }
        if (stopped) return;
        const read = normalizeDesktopStreamRead(rawRead);
        if (read === null) {
          this.log("warn", "desktop-presence-chat-stream-invalid", { reason: "invalid-read-result" });
          await emitStreamError("STREAM_UNAVAILABLE");
          return;
        }
        if (read.gap !== null) {
          await emitStreamError(liveGapErrorCode(read.gap));
          return;
        }
        const next = buildDesktopStreamBatch(read.events, cursor);
        if (next === null) {
          this.log("warn", "desktop-presence-chat-stream-invalid", { reason: "invalid-event-batch" });
          await emitStreamError("STREAM_INVALID");
          return;
        }
        cursor = next.nextSeq;
        events = next.events;
        // Latch terminal: a host adapter may report it only once, while the broker keeps it sticky.
        // Either way, keep draining until a read returns no further events, then end.
        terminal = terminal || read.terminal;
      }
    } finally {
      stopped = true;
      if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
      for (const wake of [...stopWaiters]) wake();
      stopWaiters.clear();
      this.streamWriters.delete(stopWriter);
      res.off("close", onClose);
      this.closeStreamHandle(handle);
    }
  }

  /**
   * POST /v1/chat/stream: same Bearer and body contract as POST /v1/chat, then NDJSON only.
   * A client disconnect after hand-off stops this writer but never cancels the host turn, so
   * GET /v1/chat/stream/:attemptId can resume it. `signal` is aborted only before hand-off.
   */
  private async receiveChatStream(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const abort = new AbortController();
    let handedOff = false;
    let clientClosed = false;
    const onClose = () => {
      if (res.writableEnded) return;
      clientClosed = true;
      if (!handedOff) abort.abort();
    };
    res.on("close", onClose);
    let ownedHandle: DesktopChatStreamHandle | null = null;
    try {
      const body = await this.readDesktopJson(req, 64 * 1024, "对话请求过大");
      const input = parseDesktopChatRequest(body);
      if (!this.opts.streamChat) {
        throw new DesktopChatError(501, "STREAM_UNAVAILABLE", "SuperFish 流式对话服务尚未连接");
      }
      let rawHandle: unknown;
      try {
        rawHandle = await this.opts.streamChat(input, abort.signal);
      } catch (error) {
        if (error instanceof DesktopChatError) throw error;
        if (abort.signal.aborted) throw new DesktopChatError(499, "ABORTED", "流式对话请求已取消");
        this.log("warn", "desktop-presence-chat-stream-failed", { error: logErrorText(error) });
        throw this.streamErrorFor(error, "stream");
      }
      const handle = this.acceptStreamHandle(rawHandle, null);
      if (!handle) {
        this.log("warn", "desktop-presence-chat-stream-invalid", { reason: "invalid-handle" });
        throw new DesktopChatError(502, "STREAM_UNAVAILABLE", DESKTOP_STREAM_HTTP_ERRORS.STREAM_UNAVAILABLE!.message);
      }
      handedOff = true;
      ownedHandle = handle;
      this.registerActiveStream(handle);
      if (clientClosed || res.destroyed || res.writableEnded) return;
      const first = await this.readInitialStreamBatch(handle, 0);
      if (clientClosed || res.destroyed || res.writableEnded) return;
      const streamHandle = handle;
      ownedHandle = null;
      await this.serveChatStream(res, streamHandle, streamHandle.attemptId, first);
    } catch (error) {
      if (res.headersSent) {
        if (!res.writableEnded && !res.destroyed) {
          try { res.end(); } catch { /* best effort */ }
        }
        if (!(error instanceof DesktopChatError)) {
          this.log("warn", "desktop-presence-chat-stream-failed", { error: logErrorText(error) });
        }
        return;
      }
      if (res.destroyed || res.writableEnded) return;
      if (error instanceof DesktopChatError) {
        this.failure(res, error.status, error.code, error.message);
        return;
      }
      this.log("warn", "desktop-presence-chat-stream-failed", { error: logErrorText(error) });
      this.failure(res, 502, "STREAM_UNAVAILABLE", DESKTOP_STREAM_HTTP_ERRORS.STREAM_UNAVAILABLE!.message);
    } finally {
      res.off("close", onClose);
      if (ownedHandle) this.closeStreamHandle(ownedHandle);
    }
  }

  /**
   * GET /v1/chat/stream/:attemptId?afterSeq=N: reconnect/replay from the host-owned buffer.
   * Never calls streamChat or a model; an unknown/expired cursor is a safe failure, not a final.
   */
  private async resumeChatStreamRequest(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const match = /^\/v1\/chat\/stream\/([^/]+)$/.exec(url.pathname);
    if (!match) return this.failure(res, 404, "NOT_FOUND", "unknown route");
    let attemptId: string;
    try {
      attemptId = decodeURIComponent(match[1]!);
    } catch {
      return this.failure(res, 400, "INVALID_ATTEMPT_ID", "attemptId 无效");
    }
    if (!DESKTOP_STREAM_ATTEMPT_ID.test(attemptId)) {
      return this.failure(res, 400, "INVALID_ATTEMPT_ID", "attemptId 无效");
    }
    const afterSeq = parseDesktopStreamCursor(url.searchParams.get("afterSeq"));
    if (afterSeq === null) return this.failure(res, 400, "INVALID_SEQUENCE", "afterSeq 必须是非负整数");
    if (!this.opts.resumeChatStream) {
      return this.failure(res, 404, "STREAM_NOT_FOUND", DESKTOP_STREAM_HTTP_ERRORS.STREAM_NOT_FOUND!.message);
    }
    let rawHandle: DesktopChatStreamHandle | null;
    try {
      rawHandle = this.opts.resumeChatStream(attemptId, afterSeq);
    } catch (error) {
      this.log("warn", "desktop-presence-chat-stream-resume-failed", { error: logErrorText(error) });
      const mapped = this.streamErrorFor(error, "stream");
      return this.failure(res, mapped.status, mapped.code, mapped.message);
    }
    if (rawHandle === null || rawHandle === undefined) {
      return this.failure(res, 404, "STREAM_NOT_FOUND", DESKTOP_STREAM_HTTP_ERRORS.STREAM_NOT_FOUND!.message);
    }
    const handle = this.acceptStreamHandle(rawHandle, attemptId);
    if (!handle) {
      this.log("warn", "desktop-presence-chat-stream-invalid", { reason: "invalid-handle" });
      return this.failure(res, 502, "STREAM_UNAVAILABLE", DESKTOP_STREAM_HTTP_ERRORS.STREAM_UNAVAILABLE!.message);
    }
    let ownedHandle: DesktopChatStreamHandle | null = handle;
    try {
      if (!this.activeStreams.has(attemptId)) this.registerActiveStream(handle);
      const first = await this.readInitialStreamBatch(handle, afterSeq);
      if (res.destroyed || res.writableEnded) return;
      ownedHandle = null;
      await this.serveChatStream(res, handle, attemptId, first);
    } catch (error) {
      if (res.headersSent) {
        if (!res.writableEnded && !res.destroyed) {
          try { res.end(); } catch { /* best effort */ }
        }
        return;
      }
      if (res.destroyed || res.writableEnded) return;
      if (error instanceof DesktopChatError) {
        this.failure(res, error.status, error.code, error.message);
        return;
      }
      this.log("warn", "desktop-presence-chat-stream-resume-failed", { error: logErrorText(error) });
      this.failure(res, 502, "STREAM_UNAVAILABLE", DESKTOP_STREAM_HTTP_ERRORS.STREAM_UNAVAILABLE!.message);
    } finally {
      if (ownedHandle) this.closeStreamHandle(ownedHandle);
    }
  }

  /**
   * POST /v1/chat/cancel: the single narrow control action on this bridge. It accepts only
   * { attemptId }, cancels only that active attempt's host handle with "owner_cancelled", and
   * never exposes any other handle method, reason, or administrative capability over HTTP.
   */
  private async receiveChatCancel(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const body = await this.readDesktopJson(req, 8 * 1024, "取消请求过大");
      if (!isRecord(body) || Object.keys(body).some((key) => key !== "attemptId")) {
        return this.failure(res, 400, "INVALID_CANCEL", "取消请求只接受 attemptId");
      }
      const attemptId = body.attemptId;
      if (typeof attemptId !== "string" || !DESKTOP_STREAM_ATTEMPT_ID.test(attemptId)) {
        return this.failure(res, 400, "INVALID_CANCEL", "attemptId 无效");
      }
      const handle = this.activeStreams.get(attemptId);
      if (!handle || typeof handle.cancel !== "function") {
        return this.failure(res, 404, "CANCEL_NOT_FOUND", DESKTOP_STREAM_HTTP_ERRORS.CANCEL_NOT_FOUND!.message);
      }
      try {
        await handle.cancel("owner_cancelled");
      } catch (error) {
        const mapped = this.streamErrorFor(error, "cancel");
        if (mapped.code === "CANCEL_NOT_FOUND" && this.activeStreams.get(attemptId) === handle) {
          this.activeStreams.delete(attemptId);
        }
        if (!(error instanceof DesktopChatError) && mapped.code === "CANCEL_UNAVAILABLE") {
          this.log("warn", "desktop-presence-chat-cancel-failed", { error: logErrorText(error) });
        }
        return this.failure(res, mapped.status, mapped.code, mapped.message);
      }
      return this.reply(res, 200, { ok: true });
    } catch (error) {
      if (error instanceof DesktopChatError) {
        if (!res.headersSent) return this.failure(res, error.status, error.code, error.message);
        return;
      }
      if (res.headersSent || res.destroyed || res.writableEnded) return;
      this.log("warn", "desktop-presence-chat-cancel-failed", { error: logErrorText(error) });
      return this.failure(res, 502, "CANCEL_UNAVAILABLE", DESKTOP_STREAM_HTTP_ERRORS.CANCEL_UNAVAILABLE!.message);
    }
  }

}
