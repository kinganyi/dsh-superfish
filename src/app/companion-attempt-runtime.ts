/**
 * Application-level glue for the opt-in Companion attempt lifecycle.
 *
 * This module only holds pure helpers: the canonical request digest, safe typed errors that are
 * exposed to the HTTP / desktop bridge, store-result mapping and the model-run observation
 * contract. It never opens a database, constructs a store or retries a model call.
 *
 * The attempt ledger itself (domain/companion-attempt.ts + storage/companion-attempt-store.ts)
 * remains the only authority for state transitions. In particular, a pre-send rejection can only
 * cancel a `requested` row: migration 0027 permits `failed` solely for stale-before-send recovery
 * (`requested_expired`) with `sent_at IS NULL`, so no sent/unknown marker is ever forged here.
 */
import {
  CompanionAttemptError,
  type CompanionAttemptDelivery,
  type CompanionAttemptFinishKind,
  type CompanionAttemptReasonCode,
  type CompanionAttemptSurface,
  type CompanionAttemptUsage,
  type CompanionAttemptView,
  type CompanionModelEngine,
} from "../domain/companion-attempt.ts";
import { sha256Hex } from "../domain/hashing.ts";
import type { CompanionAttemptStore } from "../storage/companion-attempt-store.ts";

/** Typed failures that may cross the HomeService / desktop bridge boundary. Messages are fixed. */
export type CompanionAttemptRuntimeErrorCode =
  | "ATTEMPT_CONFLICT"
  | "ATTEMPT_UNKNOWN"
  | "ATTEMPT_NOT_SENT"
  | "ATTEMPT_IN_PROGRESS"
  | "ATTEMPT_FINALIZE_FAILED"
  | "ATTEMPT_STORAGE_FAILED";

/** Safe, fixed user-facing messages. They never contain digests, tokens or provider errors. */
export const COMPANION_ATTEMPT_SAFE_MESSAGES = Object.freeze({
  conflict: "请求标识已用于另一项请求，或该请求已结束且没有可用答复；请使用新的请求标识重试。",
  unknown: "该请求上次的模型调用结果未知，不能自动重试；如需重试请使用新的请求标识。",
  notSent: "本次请求尚未发送给模型，未写入任何答复，请稍后重试。",
  inProgress: "该请求正在处理中，请勿重复发送。",
  finalizeFailed: "答复已保存，但请求状态尚未确认；请使用同一请求标识重试以完成确认。",
  storageFailed: "请求状态暂时无法保存，本次未写入任何答复，请稍后重试。",
  replayFinal: "该请求已完成，不能再次调用模型。",
  replayTerminal: "该请求已结束且不能自动重发，请使用新的请求标识重试。",
} as const);

export class CompanionAttemptRuntimeError extends Error {
  readonly code: CompanionAttemptRuntimeErrorCode;

  constructor(code: CompanionAttemptRuntimeErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "CompanionAttemptRuntimeError";
    this.code = code;
  }
}

/** Stable HTTP status mapping for the loopback desktop bridge and the home routes. */
export function companionAttemptHttpStatus(code: CompanionAttemptRuntimeErrorCode): number {
  switch (code) {
    case "ATTEMPT_CONFLICT":
    case "ATTEMPT_UNKNOWN":
    case "ATTEMPT_IN_PROGRESS":
      return 409;
    case "ATTEMPT_NOT_SENT":
      return 400;
    case "ATTEMPT_FINALIZE_FAILED":
    case "ATTEMPT_STORAGE_FAILED":
      return 503;
  }
}

/**
 * Map a failed `DomainResult` from the attempt store to a stable public error. Store messages are
 * deliberately not forwarded: they may name internal fields or constraints.
 */
export function companionAttemptRuntimeErrorForCode(code: string): CompanionAttemptRuntimeError {
  switch (code) {
    case "REQUEST_CONFLICT":
    case "ATTEMPT_CONFLICT":
    case "ATTEMPT_FORBIDDEN":
    case "ATTEMPT_INVALID":
    case "ATTEMPT_NOT_FOUND":
    case "INVALID_STATE":
    case "MODEL_RUN_CONFLICT":
      return new CompanionAttemptRuntimeError("ATTEMPT_CONFLICT", COMPANION_ATTEMPT_SAFE_MESSAGES.conflict);
    default:
      return new CompanionAttemptRuntimeError("ATTEMPT_STORAGE_FAILED", COMPANION_ATTEMPT_SAFE_MESSAGES.storageFailed);
  }
}

/** Convert a thrown `CompanionAttemptError` (if any) into the public runtime error. */
export function asCompanionAttemptRuntimeError(error: unknown): CompanionAttemptRuntimeError | null {
  if (error instanceof CompanionAttemptRuntimeError) return error;
  if (error instanceof CompanionAttemptError) return companionAttemptRuntimeErrorForCode(error.code);
  return null;
}

/**
 * Classify an attempt observed before a new model call may start.
 * `null` means a stored `final` attempt may be served without invoking the model.
 */
export function companionAttemptReplayError(
  attempt: Pick<CompanionAttemptView, "state">,
  canReturnStoredFinal: boolean,
): CompanionAttemptRuntimeError | null {
  switch (attempt.state) {
    case "final":
      return canReturnStoredFinal
        ? null
        : new CompanionAttemptRuntimeError("ATTEMPT_CONFLICT", COMPANION_ATTEMPT_SAFE_MESSAGES.replayFinal);
    case "unknown":
      return new CompanionAttemptRuntimeError("ATTEMPT_UNKNOWN", COMPANION_ATTEMPT_SAFE_MESSAGES.unknown);
    case "requested":
    case "sent":
    case "receiving":
      return new CompanionAttemptRuntimeError("ATTEMPT_IN_PROGRESS", COMPANION_ATTEMPT_SAFE_MESSAGES.inProgress);
    default:
      return new CompanionAttemptRuntimeError("ATTEMPT_CONFLICT", COMPANION_ATTEMPT_SAFE_MESSAGES.replayTerminal);
  }
}

/** Effective ledger channel for one turn; desktop-pet only when the trusted question says so. */
export function companionAttemptChannel(delivery: "desktop-pet" | undefined | null): {
  readonly surface: CompanionAttemptSurface;
  readonly delivery: CompanionAttemptDelivery | null;
} {
  return delivery === "desktop-pet"
    ? { surface: "desktop-pet", delivery: "desktop-pet" }
    : { surface: "home", delivery: null };
}

/** Trusted host-supplied binding for the attempt behind one opt-in Context V2 turn. */
export interface CompanionAttemptRequestBinding {
  readonly requestId: string;
  readonly threadId: string;
  readonly previousMessageId?: string | null;
}

/** Trusted facts hashed into `inputDigest`. Never derived from model text or an HTTP body hash. */
export interface CompanionAttemptPayloadFacts {
  readonly text: string;
  readonly threadId: string;
  readonly previousMessageId?: string | null;
  readonly originId?: string | null;
  readonly includeLocalHistory?: boolean;
  readonly delivery?: CompanionAttemptDelivery | null;
}

/**
 * Canonical SHA-256 of the trusted request payload. A fixed-order tuple plus a version tag is the
 * canonical form; adding/reordering a field requires bumping the tag (and therefore the hash).
 */
export function companionAttemptInputDigest(facts: CompanionAttemptPayloadFacts): string {
  return sha256Hex(JSON.stringify([
    "sf-companion-attempt-input-v1",
    facts.text,
    facts.threadId,
    facts.previousMessageId ?? null,
    facts.originId ?? null,
    facts.includeLocalHistory === true,
    facts.delivery === "desktop-pet" ? "desktop-pet" : null,
  ]));
}

/**
 * Deterministic id for the brand-new conversation a first, thread-less request would create.
 * Replaying the same owner+requestId (including after a failed/unknown attempt) must reuse the
 * same ledger binding rather than allocate a fresh threadId and turn a replay into a conflict.
 */
export function companionAttemptThreadId(ownerId: string, requestId: string): string {
  return "ct_" + sha256Hex(`sf-companion-attempt-thread-v1\n${ownerId}\n${requestId}`).slice(0, 26);
}

/** Monotonic milliseconds for duration measurement only; never used as a wall-clock timestamp. */
export function companionMonotonicNowMs(): number {
  return globalThis.performance.now();
}

/**
 * What one real model call produced. Emitted by the inquiry immediately after the stream helper
 * returns, including provider failures/timeouts; missing usage stays null and is never guessed.
 *
 * Timing semantics:
 *  - `startedAt` / `endedAt` are wall-clock ISO timestamps. `endedAt` is derived from the
 *    monotonic elapsed time (`startedAt + durationMs`), so a wall-clock jump during the call can
 *    never produce a negative or shifted duration.
 *  - `durationMs` is the rounded monotonic elapsed time of the real provider stream call.
 *  - `firstTokenAt` / `firstTokenMs` describe the first *visible answer text* emitted by the
 *    Context V2 projector while the provider stream was still being consumed. Raw provider
 *    chunks (JSON wrapper/keys/escapes, reasoning deltas, proposal/lookup text) are not tokens
 *    for this field. Missing text, failures, cancellation and timeouts stay null.
 */
export interface CompanionModelRunObservation {
  readonly engine: CompanionModelEngine;
  readonly providerRoute: string;
  readonly modelRef: string;
  readonly startedAt: string;
  readonly endedAt: string;
  /** Monotonic duration of the real stream call, rounded to whole milliseconds. */
  readonly durationMs: number;
  /** First visible answer text emission, or null when no such emission was observed. */
  readonly firstTokenAt: string | null;
  /** Monotonic milliseconds from stream start to the first visible answer text emission. */
  readonly firstTokenMs: number | null;
  readonly finishKind: CompanionAttemptFinishKind;
  readonly timedOut: boolean;
  readonly threw: boolean;
  /** Actual provider usage when the stream exposed it; null means unknown. */
  readonly usage: CompanionAttemptUsage | null;
  readonly errorCode: CompanionAttemptReasonCode | null;
}

export type ModelRunObserver = (observation: CompanionModelRunObservation) => void;

/**
 * Persist actual model-run accounting for one already-`sent` attempt. This is best effort:
 * a ledger write failure must not turn a committed reply into an error nor hide a provider
 * failure. Unknown usage is stored as NULL, never defaulted. Missing finishKind falls back to
 * the observation's real finish kind; callers finalizing a successful reply pass `"stop"`.
 */
export function recordCompanionModelRunBestEffort(
  store: CompanionAttemptStore,
  attemptId: string,
  observation: CompanionModelRunObservation,
  overrides: {
    readonly finishKind?: CompanionAttemptFinishKind;
    readonly errorCode?: CompanionAttemptReasonCode | null;
  } = {},
): void {
  try {
    const errorCode = overrides.errorCode === undefined ? observation.errorCode : overrides.errorCode;
    // A run that ends in an error/interrupt (including invalid output discovered after streaming
    // began) persists NULL first-token latency even if a visible prefix was emitted. Only a
    // successful run (errorCode null) records first_token_at/first_token_ms.
    const firstTokenAt = errorCode === null ? observation.firstTokenAt : null;
    const firstTokenMs = errorCode === null ? observation.firstTokenMs : null;
    store.recordModelRun({
      attemptId,
      engine: observation.engine,
      providerRoute: observation.providerRoute,
      modelRef: observation.modelRef,
      startedAt: observation.startedAt,
      endedAt: observation.endedAt,
      firstTokenAt,
      firstTokenMs,
      durationMs: observation.durationMs,
      finishKind: overrides.finishKind ?? observation.finishKind,
      inputTokens: observation.usage?.inputTokens ?? null,
      outputTokens: observation.usage?.outputTokens ?? null,
      cacheReadTokens: observation.usage?.cacheReadTokens ?? null,
      cacheWriteTokens: observation.usage?.cacheWriteTokens ?? null,
      reasoningTokens: observation.usage?.reasoningTokens ?? null,
      fallbackKind: null,
      errorCode,
    });
  } catch {
    /* Accounting is evidence only; the attempt state remains the authority. */
  }
}
