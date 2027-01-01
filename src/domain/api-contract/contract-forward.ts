/**
 * Phase 0 v1 frozen contract — One-click Forward & Context Cards (WP8).
 *
 * Sources:
 * - `02` D2.1–D2.3:
 *   - `sf_forward_records` field list (`client_request_id UNIQUE` idempotency, `source_locator_json`
 *     `{type:'message'|'turn'|'text_selection'|'artifact', messageId?, turnSeq?, quoteText?}`,
 *     `target_kind` 3 values, `delivery_mode` 5 values, `status` 3 values).
 *   - `POST /forward` body (`clientRequestId`, `sourceSnapshot`, `note`, `target`) and stable
 *     `requestId = fwd:<clientRequestId>` (also `01` §5.7 (4) `fwd:<clientRequestId>`).
 *   - `POST /forward/draft-record` records `status='drafted'` audit only — default for `dsh_session`
 *     is "draft first, never blind send" (`02` D2.2 rule 2); `send_now` requires explicit opt-in.
 *   - Hop protection (`hopCount + 1` capped by room hop limit) and prompt-injection guard
 *     (forwarded content is data, not a high-priority user command).
 * - `integration-contract-notes.md` §五.4: `presentedFileUrl` coordinate links and forward refs.
 *
 * Purity: zero runtime imports, pure types, `as const` sets and pure functions.
 */

export const CONTRACT_FORWARD_SCHEMA_VERSION = 1 as const;

export const FORWARD_SOURCE_LOCATOR_TYPES = ["message", "turn", "text_selection", "artifact"] as const;
export type ForwardSourceLocatorType = (typeof FORWARD_SOURCE_LOCATOR_TYPES)[number];

export const FORWARD_TARGET_KINDS = ["steering_room", "dsh_session", "external_card"] as const;
export type ForwardTargetKind = (typeof FORWARD_TARGET_KINDS)[number];

export const FORWARD_DELIVERY_MODES = [
  "room_send",
  "draft_only",
  "send_now",
  "external_bridge",
  "copy_card",
] as const;
export type ForwardDeliveryMode = (typeof FORWARD_DELIVERY_MODES)[number];

export const FORWARD_RECORD_STATUSES = ["drafted", "sent", "failed"] as const;
export type ForwardRecordStatus = (typeof FORWARD_RECORD_STATUSES)[number];

export const FORWARD_API_PREFIX = "/forward" as const;
export const FORWARD_SEND_API_PATH = "/forward" as const;
export const FORWARD_DRAFT_RECORD_API_PATH = "/forward/draft-record" as const;

/** `source_locator_json` shape (`02` D2.3 line 534). */
export interface ForwardSourceLocatorDto {
  readonly type: ForwardSourceLocatorType;
  readonly messageId?: string;
  readonly turnSeq?: number;
  readonly quoteText?: string;
}

/** `sourceSnapshot` body object (`02` D2.2 line 501 exact fields). */
export interface ForwardSourceSnapshotDto {
  readonly sourceSessionId?: string;
  readonly sourceSessionTitle: string;
  readonly speakerLabel: string;
  readonly quoteText: string;
  readonly capturedAt: string;
}

export type ForwardTargetDto =
  | {
      readonly kind: "steering_room";
      readonly projectKey: string;
      readonly mentionBotIds?: readonly string[];
    }
  | {
      readonly kind: "dsh_session";
      readonly sessionId: string;
      readonly mode: "draft_only" | "send_now";
    }
  | {
      readonly kind: "external_card";
      readonly deliveryMode?: "copy_card" | "external_bridge";
      readonly recipientLabel?: string;
      readonly externalChannelRef?: string;
    };

/** `POST /forward` request body (with optional structured `sourceLocator` for two-hop provenance). */
export interface ForwardCreateRequestDto {
  readonly clientRequestId: string;
  readonly sourceSnapshot: ForwardSourceSnapshotDto;
  readonly sourceLocator?: ForwardSourceLocatorDto;
  readonly note?: string;
  readonly target: ForwardTargetDto;
}

/** `POST /forward/draft-record` request body — audit row `status='drafted'`, never calls `promptSession`. */
export interface ForwardDraftRecordRequestDto {
  readonly clientRequestId: string;
  readonly sourceSnapshot: ForwardSourceSnapshotDto;
  readonly sourceLocator?: ForwardSourceLocatorDto;
  readonly note?: string;
  readonly targetSessionId: string;
}

/** `sf_forward_records` row DTO (camelCase of all `02` D2.3 line 534 columns). */
export interface ForwardRecordDto {
  readonly forwardId: string;
  readonly clientRequestId: string;
  readonly sourceSessionUid: string | null;
  readonly sourceSessionTitle: string;
  readonly sourceLocator: ForwardSourceLocatorDto | null;
  readonly speakerLabel: string;
  readonly quoteText: string;
  readonly note: string | null;
  readonly targetKind: ForwardTargetKind;
  readonly targetProjectId: string | null;
  readonly targetSessionUid: string | null;
  readonly deliveryMode: ForwardDeliveryMode;
  readonly status: ForwardRecordStatus;
  readonly receiptRoomMessageId: string | null;
  readonly receiptPromptRequestId: string | null;
  readonly errorMessage: string | null;
  readonly createdByKind: "human" | "bot";
  readonly createdById: string;
  readonly createdAt: string;
}

/** Success/progress receipt for forward requests (includes honest queue stage, never fakes read/delivered). */
export interface ForwardReceiptDto {
  readonly forwardId: string;
  readonly status: ForwardRecordStatus;
  readonly roomMessageId?: string;
  readonly projectKey?: string;
  readonly threadId?: string;
  readonly promptRequestId?: string;
  readonly redactedCount: number;
  readonly deduplicated: boolean;
  readonly deliveryStage?: import("./contract-orchestration.ts").DeliveryStage;
  readonly errorMessage?: string | null;
}

/** Structured reference embedded outside human-readable room text so URLs stay clean (`02` line 504). */
export interface ForwardProvenanceRefDto {
  readonly forwardId: string;
  readonly sourceSessionUid: string | null;
  readonly sourceSessionTitle: string;
  readonly messageId?: string;
  readonly turnSeq?: number;
  readonly capturedAt: string;
  readonly forwarded: true;
}

/** Pure deterministic host `requestId` (`fwd:<clientRequestId>`, `02` line 505 & `01` line 1299). */
export function buildForwardPromptRequestId(clientRequestId: string): string {
  if (typeof clientRequestId !== "string" || clientRequestId.trim().length === 0) {
    throw new TypeError("clientRequestId must be a non-empty string");
  }
  return `fwd:${clientRequestId.trim()}`;
}

/**
 * Pure "default never blind-send" guard for `POST /forward`:
 * - `steering_room` is allowed (user explicitly saw preview & clicked send in dialog, `02` line 499);
 * - `dsh_session` is allowed ONLY with explicit `target.mode === 'send_now'` — `draft_only` must use
 *   `/forward/draft-record` + client `setDraft` instead (`02` lines 509–522).
 */
export function canSubmitToForwardSendEndpoint(request: Pick<ForwardCreateRequestDto, "target">): {
  readonly allowed: boolean;
  readonly reasonCode?: string;
} {
  const target = request.target;
  if (!target || typeof target !== "object") return { allowed: false, reasonCode: "INVALID_FORWARD_TARGET" };
  if (target.kind === "steering_room") return { allowed: true };
  if (target.kind === "dsh_session") {
    return target.mode === "send_now"
      ? { allowed: true }
      : { allowed: false, reasonCode: "FORWARD_DRAFT_ONLY_USE_DRAFT_ENDPOINT" };
  }
  if (target.kind === "external_card") {
    return target.deliveryMode === "copy_card"
      ? { allowed: false, reasonCode: "FORWARD_COPY_CARD_CLIENT_SIDE_ONLY" }
      : { allowed: true };
  }
  return { allowed: false, reasonCode: "INVALID_FORWARD_TARGET" };
}

/** Hop increment guard (`02` D2.3 rule: forward inherits `hopCount + 1` bounded by room hop limit). */
export function computeForwardNextHop(
  currentHopCount: number | undefined,
  maxHopCount: number,
): { readonly allowed: boolean; readonly nextHop: number } {
  const base = typeof currentHopCount === "number" && Number.isSafeInteger(currentHopCount) && currentHopCount >= 0
    ? currentHopCount
    : 0;
  const nextHop = base + 1;
  if (!Number.isSafeInteger(maxHopCount) || maxHopCount < 1) return { allowed: false, nextHop };
  return { allowed: nextHop <= maxHopCount, nextHop };
}

function inClosedSet<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (values as readonly string[]).includes(value);
}

export function isForwardTargetKind(value: unknown): value is ForwardTargetKind {
  return inClosedSet(FORWARD_TARGET_KINDS, value);
}

export function isForwardDeliveryMode(value: unknown): value is ForwardDeliveryMode {
  return inClosedSet(FORWARD_DELIVERY_MODES, value);
}

export function isForwardRecordStatus(value: unknown): value is ForwardRecordStatus {
  return inClosedSet(FORWARD_RECORD_STATUSES, value);
}

export function isForwardSourceLocator(value: unknown): value is ForwardSourceLocatorDto {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  if (!inClosedSet(FORWARD_SOURCE_LOCATOR_TYPES, v.type)) return false;
  if (v.messageId !== undefined && typeof v.messageId !== "string") return false;
  if (v.turnSeq !== undefined && (typeof v.turnSeq !== "number" || !Number.isSafeInteger(v.turnSeq))) return false;
  if (v.quoteText !== undefined && typeof v.quoteText !== "string") return false;
  return true;
}

export function isForwardTarget(value: unknown): value is ForwardTargetDto {
  if (typeof value !== "object" || value === null) return false;
  const t = value as Record<string, unknown>;
  if (t.kind === "steering_room") {
    if (typeof t.projectKey !== "string" || t.projectKey.trim().length === 0) return false;
    if (t.mentionBotIds !== undefined && (!Array.isArray(t.mentionBotIds) || !t.mentionBotIds.every((x) => typeof x === "string"))) {
      return false;
    }
    return true;
  }
  if (t.kind === "dsh_session") {
    return (
      typeof t.sessionId === "string" &&
      t.sessionId.trim().length > 0 &&
      (t.mode === "draft_only" || t.mode === "send_now")
    );
  }
  if (t.kind === "external_card") {
    return t.deliveryMode === undefined || t.deliveryMode === "copy_card" || t.deliveryMode === "external_bridge";
  }
  return false;
}

export function isForwardCreateRequest(value: unknown): value is ForwardCreateRequestDto {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  if (typeof v.clientRequestId !== "string" || v.clientRequestId.trim().length === 0) return false;
  if (!isForwardTarget(v.target)) return false;
  if (v.sourceLocator !== undefined && !isForwardSourceLocator(v.sourceLocator)) return false;
  if (v.note !== undefined && typeof v.note !== "string") return false;
  if (typeof v.sourceSnapshot !== "object" || v.sourceSnapshot === null) return false;
  const s = v.sourceSnapshot as Record<string, unknown>;
  return (
    typeof s.sourceSessionTitle === "string" &&
    s.sourceSessionTitle.trim().length > 0 &&
    typeof s.speakerLabel === "string" &&
    s.speakerLabel.trim().length > 0 &&
    typeof s.quoteText === "string" &&
    s.quoteText.trim().length > 0 &&
    typeof s.capturedAt === "string" &&
    s.capturedAt.trim().length > 0 &&
    (s.sourceSessionId === undefined || typeof s.sourceSessionId === "string")
  );
}
