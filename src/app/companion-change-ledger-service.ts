/**
 * Companion change ledger (Phase II P2) — pure, derived, read-only owner projection.
 *
 * One normalized activity view over three sources that already exist:
 *   - pending Companion proposals (`CompanionStore.pendingProposals()`, memory/commitment/reflection);
 *   - active in-memory DSH session alerts (`DshSessionAlerts.activeItems()`);
 *   - non-terminal attention-queue items (`M5AttentionStore.listAttentionItems()`).
 *
 * This is a read model, not a second source of truth: there is no table, migration, persistence,
 * write, acknowledgement, resolution, timer, model call or UI in this module. Every call reads
 * the injected providers afresh, projects whitelist DTOs and drops everything else. A provider
 * that throws (or returns a non-array) only adds the fixed `source_unavailable` warning; the
 * other sources still answer and no raw error text leaves this module. Optional missing sources
 * are simply empty.
 *
 * Identity: `changeId = "chg_" + sha256(source|sourceId|revision)[0..32]`. It depends only on
 * public identifiers and the source revision — never on `now`. A new source revision yields a
 * new changeId.
 *
 * Cursor: `cursor = "cur_" + sha256(sorted(changeId|revision) joined by "\n")[0..32]` over the
 * COMPLETE filtered/deduplicated snapshot (before limit/offset). It is a deterministic snapshot
 * token only: NOT a resume cursor, NOT a delta/since token, and not persisted. The response
 * always contains the full page model; there is no since/delta parameter. An empty snapshot has
 * one stable `cur_` value (sha256 of the empty string).
 *
 * Ordering: `decisionRequired` true first, then urgency (urgent > high > normal > low), then
 * `updatedAt` descending, `createdAt` descending, `changeId` ascending. Duplicate
 * `source|sourceId` entries keep the highest numeric revision, then the newest `updatedAt`, then
 * the lexicographically smallest `changeId` (independent of provider order).
 *
 * Safety: DTO fields are rebuilt field by field. Free text (titles, summaries) is flattened to
 * one line, stripped of control/bidi/zero-width characters, redacted with `redactPresenceText`
 * (paths and credentials) and capped by Unicode code points (title 160, summary 240). Session
 * alerts never expose cwd, questions, error text, toolName or reason; attention summaries never
 * repeat the reason body. `visibility` is always `"owner"`; `openIntent` carries a `ct_` thread id
 * or a conservative session id only when it passes the existing format guards.
 */
import {
  isCompanionThreadId,
  type CompanionPendingProposal,
} from "../domain/companion.ts";
import { sha256Hex } from "../domain/hashing.ts";
import { redactPresenceText } from "../domain/presence-redact.ts";
import { isSafeHostSessionId } from "../domain/session-alert-view.ts";
import type {
  AttentionItemView,
  AttentionKind,
  AttentionStatus,
} from "../domain/storage-port.ts";
import type { SessionAlert, SessionAlertKind } from "../host/dsh-session-alerts.ts";

export type CompanionChangeSource = "memory_suggestion" | "session_alert" | "attention";
export type CompanionChangePriority = "urgent" | "high" | "normal" | "low";
export type CompanionChangeOpenIntent =
  | { readonly kind: "open_thread"; readonly threadId: string }
  | { readonly kind: "open_session"; readonly hostSessionId: string }
  | null;

/** Whitelist DTO of one derived change. React (in a future UI) must render these as plain text. */
export interface CompanionChange {
  readonly changeId: string;
  readonly source: CompanionChangeSource;
  readonly sourceId: string;
  readonly kind: string;
  readonly title: string;
  readonly summary?: string;
  readonly priority: CompanionChangePriority;
  readonly decisionRequired: boolean;
  readonly visibility: "owner";
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly revision: string | number;
  readonly openIntent: CompanionChangeOpenIntent;
}

export type CompanionChangeLedgerWarning = "source_unavailable";

export interface CompanionChangeLedgerQuery {
  readonly limit?: number;
  readonly offset?: number;
}

export interface CompanionChangeLedgerPage {
  readonly generatedAt: string;
  readonly cursor: string;
  readonly changes: readonly CompanionChange[];
  readonly total: number;
  readonly limit: number;
  readonly offset: number;
  readonly hasMore: boolean;
  readonly warnings: readonly CompanionChangeLedgerWarning[];
}

export interface CompanionChangeAttentionSource {
  list(): readonly AttentionItemView[];
}

export interface CompanionChangeLedgerDeps {
  readonly pendingProposals?: () => CompanionPendingProposal[];
  readonly sessionAlerts?: () => readonly SessionAlert[];
  readonly attention?: CompanionChangeAttentionSource;
  readonly now?: () => number;
}

export const COMPANION_CHANGE_LEDGER_DEFAULT_LIMIT = 50;
export const COMPANION_CHANGE_LEDGER_MIN_LIMIT = 1;
export const COMPANION_CHANGE_LEDGER_MAX_LIMIT = 100;
export const COMPANION_CHANGE_LEDGER_MAX_TITLE_CHARS = 160;
export const COMPANION_CHANGE_LEDGER_MAX_SUMMARY_CHARS = 240;
const CHANGE_ID_HEX_CHARS = 32;
const CURSOR_HEX_CHARS = 32;
const MAX_SOURCE_ID_CHARS = 512;
const EMPTY_SNAPSHOT_CURSOR = `cur_${sha256Hex("").slice(0, CURSOR_HEX_CHARS)}`;

const PRIORITY_RANK: Readonly<Record<CompanionChangePriority, number>> = Object.freeze({
  urgent: 0,
  high: 1,
  normal: 2,
  low: 3,
});

const MEMORY_PROPOSAL_KINDS: Readonly<Record<"memory" | "commitment" | "reflection", string>> =
  Object.freeze({
    memory: "记忆建议",
    commitment: "约定建议",
    reflection: "反思建议",
  });

const SESSION_ALERT_KINDS: Readonly<Record<SessionAlertKind, {
  readonly label: string;
  readonly priority: CompanionChangePriority;
  readonly decisionRequired: boolean;
}>> = Object.freeze({
  waiting_approval: { label: "等待你的审批", priority: "urgent", decisionRequired: true },
  error: { label: "本轮出现错误", priority: "high", decisionRequired: false },
  waiting_answer: { label: "等待你的回答", priority: "high", decisionRequired: true },
  interrupted: { label: "本轮任务已中断", priority: "normal", decisionRequired: false },
  completed: { label: "本轮任务已完成", priority: "low", decisionRequired: false },
});

const ATTENTION_KINDS: Readonly<Record<AttentionKind, string>> = Object.freeze({
  stuck: "受阻",
  ready: "可处理",
  done: "已完成",
  review: "待审阅",
  approval: "待审批",
  alert: "提醒",
  digest: "摘要",
});

const DECISION_ATTENTION_KINDS: ReadonlySet<AttentionKind> = new Set(["approval", "review", "ready"]);

/** Non-terminal attention states. `acked`, `dismissed`, `expired`, `suppressed` are terminal. */
const LIVE_ATTENTION_STATUSES: ReadonlySet<AttentionStatus> = new Set([
  "open",
  "delivered",
  "snoozed",
  "escalated",
]);

/** C0/C1 controls, line/paragraph separators, bidi controls, zero-width joins and BOM. */
const UNSAFE_DISPLAY_CHARS =
  /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Read one property while tolerating hostile getters; never used to forward arbitrary fields. */
function read(value: unknown, key: string): unknown {
  if (!isRecord(value)) return undefined;
  try {
    return value[key];
  } catch {
    return undefined;
  }
}

function safeSourceId(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_SOURCE_ID_CHARS) return undefined;
  return value.isWellFormed() ? value : undefined;
}

function isoFromMillis(value: unknown): string | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return undefined;
  return date.toISOString();
}

/** Parse an ISO timestamp to a normalized UTC instant; malformed values are dropped by callers. */
function parseIsoInstant(value: unknown): { readonly iso: string; readonly ms: number } | undefined {
  if (typeof value !== "string" || value.trim().length === 0) return undefined;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return undefined;
  return { iso: new Date(ms).toISOString(), ms };
}

/**
 * Flatten free text to one display line, drop unsafe invisible characters, redact credentials
 * and absolute paths, and collapse whitespace. Returns "" for non-strings or visually empty input.
 */
function cleanDisplayText(value: unknown): string {
  if (typeof value !== "string") return "";
  const wellFormed = typeof value.toWellFormed === "function" ? value.toWellFormed() : value;
  const flattened = wellFormed.replace(UNSAFE_DISPLAY_CHARS, " ").replace(/\s+/g, " ").trim();
  if (flattened.length === 0) return "";
  return redactPresenceText(flattened).replace(UNSAFE_DISPLAY_CHARS, " ").replace(/\s+/g, " ").trim();
}

/** Cap by Unicode code points; truncation appends a single ellipsis and never splits a pair. */
function truncateCodePoints(value: string, maxChars: number): string {
  const chars = Array.from(value);
  if (chars.length <= maxChars) return value;
  return `${chars.slice(0, Math.max(0, maxChars - 1)).join("")}…`;
}

function makeChangeId(source: CompanionChangeSource, sourceId: string, revision: string | number): string {
  return `chg_${sha256Hex(`${source}|${sourceId}|${revision}`).slice(0, CHANGE_ID_HEX_CHARS)}`;
}

function freezeChange(change: CompanionChange): CompanionChange {
  if (change.openIntent !== null) Object.freeze(change.openIntent);
  return Object.freeze(change);
}

function priorityFromAttention(priority: number): CompanionChangePriority {
  // Core attention priority is lower = more urgent (default 100, 75 = review hint, 90 = ready).
  // Bands are deliberately coarse and documented in docs/COMPANION-CHANGE-LEDGER.md.
  if (priority <= 40) return "urgent";
  if (priority <= 80) return "high";
  if (priority <= 100) return "normal";
  return "low";
}

function projectMemorySuggestion(raw: unknown): CompanionChange | undefined {
  if (!isRecord(raw)) return undefined;
  if (read(raw, "proposalDismissed") === true) return undefined;
  if (read(raw, "proposalForgotten") === true || read(raw, "forgotten") === true) return undefined;
  const sourceId = safeSourceId(read(raw, "messageId"));
  if (sourceId === undefined) return undefined;
  const proposalKind = read(raw, "kind");
  if (proposalKind !== "memory" && proposalKind !== "commitment" && proposalKind !== "reflection") return undefined;
  const textRaw = read(raw, "text");
  if (typeof textRaw !== "string") return undefined;
  const createdAt = parseIsoInstant(read(raw, "createdAt"));
  if (createdAt === undefined) return undefined;
  const label = MEMORY_PROPOSAL_KINDS[proposalKind];
  const text = cleanDisplayText(textRaw);
  const titleSource = text.length > 0 ? `${label}：${text}` : label;
  const title = truncateCodePoints(titleSource, COMPANION_CHANGE_LEDGER_MAX_TITLE_CHARS);
  const summary = text.length > 0
    ? truncateCodePoints(text, COMPANION_CHANGE_LEDGER_MAX_SUMMARY_CHARS)
    : undefined;
  const threadId = read(raw, "threadId");
  const openIntent: CompanionChangeOpenIntent = isCompanionThreadId(threadId)
    ? Object.freeze({ kind: "open_thread", threadId })
    : null;
  const revision = 1;
  return freezeChange({
    changeId: makeChangeId("memory_suggestion", sourceId, revision),
    source: "memory_suggestion",
    sourceId,
    kind: "memory_suggestion",
    title,
    ...(summary !== undefined ? { summary } : {}),
    priority: "normal",
    decisionRequired: true,
    visibility: "owner",
    createdAt: createdAt.iso,
    updatedAt: createdAt.iso,
    revision,
    openIntent,
  });
}

function projectSessionAlert(raw: unknown): CompanionChange | undefined {
  if (!isRecord(raw)) return undefined;
  if (read(raw, "status") !== "active") return undefined;
  const sourceId = safeSourceId(read(raw, "id"));
  if (sourceId === undefined) return undefined;
  const alertKind = read(raw, "kind");
  if (typeof alertKind !== "string" || !Object.prototype.hasOwnProperty.call(SESSION_ALERT_KINDS, alertKind)) {
    return undefined;
  }
  const mapping = SESSION_ALERT_KINDS[alertKind as SessionAlertKind];
  const createdAt = isoFromMillis(read(raw, "createdAt"));
  const updatedAt = isoFromMillis(read(raw, "updatedAt"));
  if (createdAt === undefined || updatedAt === undefined) return undefined;
  const revision = read(raw, "revision");
  if (typeof revision !== "number" || !Number.isFinite(revision) || revision < 0) return undefined;
  const rawTitle = read(raw, "title");
  const titleText = cleanDisplayText(rawTitle);
  const title = truncateCodePoints(
    titleText.length > 0 ? titleText : `未命名会话 · ${mapping.label}`,
    COMPANION_CHANGE_LEDGER_MAX_TITLE_CHARS,
  );
  const sessionId = read(raw, "sessionId");
  const openIntent: CompanionChangeOpenIntent = isSafeHostSessionId(sessionId)
    ? Object.freeze({ kind: "open_session", hostSessionId: sessionId })
    : null;
  return freezeChange({
    changeId: makeChangeId("session_alert", sourceId, revision),
    source: "session_alert",
    sourceId,
    kind: `session_${alertKind}`,
    title,
    summary: mapping.label,
    priority: mapping.priority,
    decisionRequired: mapping.decisionRequired,
    visibility: "owner",
    createdAt,
    updatedAt,
    revision,
    openIntent,
  });
}

function projectAttentionItem(raw: unknown, nowMs: number): CompanionChange | undefined {
  if (!isRecord(raw)) return undefined;
  const sourceId = safeSourceId(read(raw, "attentionId"));
  if (sourceId === undefined) return undefined;
  const status = read(raw, "status");
  if (typeof status !== "string" || !LIVE_ATTENTION_STATUSES.has(status as AttentionStatus)) return undefined;
  const attentionKind = read(raw, "kind");
  if (
    typeof attentionKind !== "string"
    || !Object.prototype.hasOwnProperty.call(ATTENTION_KINDS, attentionKind)
  ) return undefined;
  const createdAt = parseIsoInstant(read(raw, "createdAt"));
  if (createdAt === undefined) return undefined;
  const expiresAtRaw = read(raw, "expiresAt");
  if (expiresAtRaw !== null && expiresAtRaw !== undefined) {
    if (typeof expiresAtRaw !== "string") return undefined;
    const expiresMs = Date.parse(expiresAtRaw);
    if (!Number.isFinite(expiresMs)) return undefined;
    if (expiresMs <= nowMs) return undefined;
  }
  const dedupCount = read(raw, "dedupCount");
  if (typeof dedupCount !== "number" || !Number.isFinite(dedupCount) || dedupCount < 0) return undefined;
  const rawPriority = read(raw, "priority");
  if (typeof rawPriority !== "number" || !Number.isFinite(rawPriority)) return undefined;
  const kind = attentionKind as AttentionKind;
  const label = ATTENTION_KINDS[kind];
  const rawReason = read(raw, "reason");
  const reason = cleanDisplayText(rawReason);
  const title = truncateCodePoints(
    reason.length > 0 ? reason : `注意力提醒 · ${label}`,
    COMPANION_CHANGE_LEDGER_MAX_TITLE_CHARS,
  );
  const revision = `${status}:${Math.trunc(dedupCount)}`;
  return freezeChange({
    changeId: makeChangeId("attention", sourceId, revision),
    source: "attention",
    sourceId,
    kind: `attention_${kind}`,
    title,
    summary: `注意力提醒 · ${label}`,
    priority: priorityFromAttention(rawPriority),
    decisionRequired: DECISION_ATTENTION_KINDS.has(kind),
    visibility: "owner",
    createdAt: createdAt.iso,
    updatedAt: createdAt.iso,
    revision,
    openIntent: null,
  });
}

/** True when `candidate` should replace `existing` for the same `source|sourceId`. */
function preferCandidate(candidate: CompanionChange, existing: CompanionChange): boolean {
  if (
    typeof candidate.revision === "number"
    && typeof existing.revision === "number"
    && candidate.revision !== existing.revision
  ) return candidate.revision > existing.revision;
  if (candidate.updatedAt !== existing.updatedAt) return candidate.updatedAt > existing.updatedAt;
  return candidate.changeId < existing.changeId;
}

/** decisionRequired first, urgency, newest updated/created, then changeId ascending. */
export function compareCompanionChanges(a: CompanionChange, b: CompanionChange): number {
  if (a.decisionRequired !== b.decisionRequired) return a.decisionRequired ? -1 : 1;
  const rank = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority];
  if (rank !== 0) return rank;
  if (a.updatedAt !== b.updatedAt) return a.updatedAt < b.updatedAt ? 1 : -1;
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? 1 : -1;
  return a.changeId < b.changeId ? -1 : a.changeId > b.changeId ? 1 : 0;
}

/**
 * Deterministic snapshot digest over the COMPLETE filtered/deduplicated snapshot. The hash input
 * is `changeId|revision` lines sorted by `changeId` ascending, so provider order, paging and
 * `now` (when the visible set is unchanged) never alter it. Not a resume cursor and not a delta.
 */
export function companionChangeSnapshotCursor(changes: readonly Pick<CompanionChange, "changeId" | "revision">[]): string {
  if (changes.length === 0) return EMPTY_SNAPSHOT_CURSOR;
  const pairs = changes
    .map((change) => ({ changeId: change.changeId, revision: String(change.revision) }))
    .sort((a, b) => (a.changeId < b.changeId ? -1 : a.changeId > b.changeId ? 1 : 0));
  const material = pairs.map((pair) => `${pair.changeId}|${pair.revision}`).join("\n");
  return `cur_${sha256Hex(material).slice(0, CURSOR_HEX_CHARS)}`;
}

/**
 * Pure derived read model. Construction performs no reads; each `list()` call invokes the
 * injected read providers once and never writes, acks, resolves or persists anything.
 */
export class CompanionChangeLedgerService {
  private readonly pendingProposals?: () => CompanionPendingProposal[];
  private readonly sessionAlerts?: () => readonly SessionAlert[];
  private readonly attention?: CompanionChangeAttentionSource;
  private readonly now: () => number;

  constructor(deps: CompanionChangeLedgerDeps = {}) {
    const safeDeps: CompanionChangeLedgerDeps = isRecord(deps) ? deps : {};
    if (typeof safeDeps.pendingProposals === "function") this.pendingProposals = safeDeps.pendingProposals;
    if (typeof safeDeps.sessionAlerts === "function") this.sessionAlerts = safeDeps.sessionAlerts;
    const attention = read(safeDeps, "attention");
    if (isRecord(attention) && typeof attention.list === "function") {
      this.attention = attention as unknown as CompanionChangeAttentionSource;
    }
    this.now = typeof safeDeps.now === "function" ? safeDeps.now : Date.now;
  }

  list(query: CompanionChangeLedgerQuery = {}): CompanionChangeLedgerPage {
    let nowMs: number;
    try {
      nowMs = this.now();
    } catch {
      nowMs = Date.now();
    }
    if (typeof nowMs !== "number" || !Number.isFinite(nowMs)) nowMs = Date.now();
    const generatedAt = new Date(nowMs).toISOString();

    const warnings = new Set<CompanionChangeLedgerWarning>();
    const candidates: CompanionChange[] = [];

    const collect = (
      call: (() => unknown) | undefined,
      project: (raw: unknown) => CompanionChange | undefined,
    ): void => {
      if (typeof call !== "function") return;
      let raw: unknown;
      try {
        raw = call();
      } catch {
        warnings.add("source_unavailable");
        return;
      }
      if (!Array.isArray(raw)) {
        warnings.add("source_unavailable");
        return;
      }
      let length = 0;
      try {
        length = raw.length;
      } catch {
        warnings.add("source_unavailable");
        return;
      }
      for (let index = 0; index < length; index += 1) {
        try {
          const projected = project(raw[index]);
          if (projected !== undefined) candidates.push(projected);
        } catch {
          // A hostile getter or exotic object on one item never drops the whole source.
        }
      }
    };

    collect(
      this.pendingProposals,
      (raw) => projectMemorySuggestion(raw),
    );
    collect(
      this.sessionAlerts,
      (raw) => projectSessionAlert(raw),
    );
    collect(
      this.attention ? () => this.attention!.list() : undefined,
      (raw) => projectAttentionItem(raw, nowMs),
    );

    // Deduplicate by source|sourceId, deciding independent of provider order.
    const bySource = new Map<string, CompanionChange>();
    for (const candidate of candidates) {
      const key = `${candidate.source}|${candidate.sourceId}`;
      const existing = bySource.get(key);
      if (existing === undefined || preferCandidate(candidate, existing)) bySource.set(key, candidate);
    }
    const snapshot = [...bySource.values()].sort(compareCompanionChanges);
    const cursor = companionChangeSnapshotCursor(snapshot);

    const requestedLimit = read(query, "limit");
    const limit = typeof requestedLimit === "number" && Number.isFinite(requestedLimit)
      ? Math.min(
          COMPANION_CHANGE_LEDGER_MAX_LIMIT,
          Math.max(COMPANION_CHANGE_LEDGER_MIN_LIMIT, Math.trunc(requestedLimit)),
        )
      : COMPANION_CHANGE_LEDGER_DEFAULT_LIMIT;
    const requestedOffset = read(query, "offset");
    const offset = typeof requestedOffset === "number" && Number.isFinite(requestedOffset)
      ? Math.max(0, Math.trunc(requestedOffset))
      : 0;
    const changes = Object.freeze(snapshot.slice(offset, offset + limit));

    return Object.freeze({
      generatedAt,
      cursor,
      changes,
      total: snapshot.length,
      limit,
      offset,
      hasMore: offset + changes.length < snapshot.length,
      warnings: Object.freeze([...warnings].sort()),
    });
  }
}
