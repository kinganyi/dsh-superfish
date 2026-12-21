/**
 * Opt-in wiring helpers for the in-memory Companion turn-stream broker.
 *
 * The broker is an observation/replay buffer, never the authority: the attempt ledger and the
 * Conversation TurnStore decide success. Every helper here is best effort — a broker failure
 * (open/append/close throwing) is swallowed so it can never turn a committed reply into an
 * error or a provider failure into success; the stream may simply be missing events. Nothing is
 * fabricated: a terminal is appended only when the corresponding attempt state transition has
 * already succeeded, and only to a session that is still open. No timers, no HTTP/SSE here.
 */
import {
  COMPANION_ATTEMPT_REASON_CODES,
  type CompanionAttemptFinishKind,
  type CompanionAttemptReasonCode,
  type CompanionAttemptUsage,
  type CompanionModelRunView,
} from "../domain/companion-attempt.ts";
import type { CompanionTurn } from "../domain/companion.ts";
import type { CompanionAttemptStore } from "../storage/companion-attempt-store.ts";
import {
  createTurnStreamProducer,
  type CompanionStreamErrorEventCode,
  type CompanionStreamErrorPhase,
  type CompanionTurnCancellationHandle,
  type CompanionTurnCancellationRegistry,
  type CompanionTurnStreamBroker,
  type CompanionTurnStreamFinishInput,
  type CompanionTurnStreamProducer,
} from "./companion-stream-broker.ts";

/**
 * Optional Context V2 stream wiring. Only `broker` is required; when `attemptStore` is absent
 * this option has no effect (there is no attempt id to key a session by).
 */
export interface CompanionContextV2StreamOptions {
  /** Caller-owned bounded in-memory broker. Never constructed here. */
  readonly broker: CompanionTurnStreamBroker;
  /** Optional per-attempt cancellation registry used to abort the model stream. */
  readonly cancellation?: CompanionTurnCancellationRegistry;
  /** Session TTL after the attempt opens (broker bounds 1..600000 ms; caller-owned). */
  readonly eventTtlMs?: number;
}

/**
 * Open one broker session for a freshly created attempt and append `started` (seq 1, assigned by
 * the broker). Returns the single producer instance that owns this session; returns null when
 * anything about the observation buffer fails, in which case the core turn continues without it.
 */
export function openCompanionAttemptStream(
  stream: CompanionContextV2StreamOptions | undefined,
  attemptId: string,
): CompanionTurnStreamProducer | null {
  if (!stream?.broker) return null;
  try {
    // Opportunistic cleanup of due tombstones; never a background timer.
    stream.broker.sweep();
  } catch {
    /* sweep is best effort */
  }
  let created = false;
  try {
    const result = stream.broker.open({
      attemptId,
      ...(stream.eventTtlMs !== undefined ? { ttlMs: stream.eventTtlMs } : {}),
    });
    created = result.created;
  } catch {
    return null;
  }
  try {
    const producer = createTurnStreamProducer(stream.broker, attemptId);
    producer.start();
    return producer;
  } catch {
    // Do not close a pre-existing session that we did not create.
    if (created) closeCompanionAttemptStreamBestEffort(stream.broker, attemptId);
    return null;
  }
}

/** Register a cancellation handle for this attempt; typed register failures disable cancellation. */
export function registerCompanionCancellationBestEffort(
  registry: CompanionTurnCancellationRegistry | undefined,
  attemptId: string,
): CompanionTurnCancellationHandle | undefined {
  if (!registry) return undefined;
  try {
    return registry.register(attemptId);
  } catch {
    return undefined;
  }
}

/** Safe reason code carried by a cancelled handle, or null when the handle was not cancelled. */
export function companionCancellationReason(
  handle: CompanionTurnCancellationHandle | undefined,
): CompanionAttemptReasonCode | null {
  if (!handle?.signal.aborted) return null;
  const reason: unknown = handle.signal.reason;
  if (typeof reason === "string" && (COMPANION_ATTEMPT_REASON_CODES as readonly string[]).includes(reason)) {
    return reason as CompanionAttemptReasonCode;
  }
  return "owner_cancelled";
}

function appendTerminalWhenOpen(
  broker: CompanionTurnStreamBroker | undefined,
  attemptId: string,
  event: Parameters<CompanionTurnStreamBroker["append"]>[1],
): boolean {
  if (!broker) return false;
  try {
    const info = broker.info(attemptId);
    if (!info || info.state !== "open") return false;
    if (info.lastSeq < 1) {
      // Never fabricate `started` from a finalizer: an unstarted session is not ours to finish.
      closeCompanionAttemptStreamBestEffort(broker, attemptId);
      return false;
    }
    broker.append(attemptId, event);
    return true;
  } catch {
    // Terminal append failed: make sure no open session is left behind (expires its buffer).
    closeCompanionAttemptStreamBestEffort(broker, attemptId);
    return false;
  }
}

/** Append `final` only to a still-open session whose attempt is already final. Best effort. */
export function appendCompanionStreamFinal(
  broker: CompanionTurnStreamBroker | undefined,
  attemptId: string,
  input: CompanionTurnStreamFinishInput,
): boolean {
  return appendTerminalWhenOpen(broker, attemptId, { type: "final", ...input });
}

/** Append a safe `error` terminal (closed code vocabulary + optional phase, no free text). */
export function appendCompanionStreamError(
  broker: CompanionTurnStreamBroker | undefined,
  attemptId: string,
  code: CompanionStreamErrorEventCode,
  phase?: CompanionStreamErrorPhase,
): boolean {
  return appendTerminalWhenOpen(
    broker,
    attemptId,
    phase === undefined ? { type: "error", code } : { type: "error", code, phase },
  );
}

/** Append a `cancelled` terminal with a closed safe reason code. Best effort. */
export function appendCompanionStreamCancelled(
  broker: CompanionTurnStreamBroker | undefined,
  attemptId: string,
  reasonCode: CompanionAttemptReasonCode,
): boolean {
  return appendTerminalWhenOpen(broker, attemptId, { type: "cancelled", reasonCode });
}

/** Expire an open session (clears its buffer/subscribers so it cannot leak); no-op when closed. */
export function closeCompanionAttemptStreamBestEffort(
  broker: CompanionTurnStreamBroker | undefined,
  attemptId: string,
): void {
  if (!broker) return;
  try {
    const info = broker.info(attemptId);
    if (info?.state === "open") broker.close(attemptId);
  } catch {
    /* best effort */
  }
}

/** Opportunity sweep for due sessions; no timer is ever started. */
export function sweepCompanionStreamsBestEffort(broker: CompanionTurnStreamBroker | undefined): void {
  if (!broker) return;
  try {
    broker.sweep();
  } catch {
    /* best effort */
  }
}

/** Map only the actually observed, non-null usage counters of a stored ModelRun projection. */
export function usageFromCompanionModelRun(
  run: CompanionModelRunView | null | undefined,
): CompanionAttemptUsage | undefined {
  if (!run) return undefined;
  const usage: {
    inputTokens?: number | null;
    outputTokens?: number | null;
    cacheReadTokens?: number | null;
    cacheWriteTokens?: number | null;
    reasoningTokens?: number | null;
  } = {};
  let any = false;
  for (const key of ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens"] as const) {
    const value = run[key];
    if (value !== null && value !== undefined) {
      usage[key] = value;
      any = true;
    }
  }
  return any ? usage : undefined;
}

/** Build the safe final-event metadata from the committed turn (no text, prompts or secrets). */
export function companionStreamFinalInput(
  turn: CompanionTurn,
  finishKind: CompanionAttemptFinishKind,
  usage?: CompanionAttemptUsage,
): CompanionTurnStreamFinishInput {
  const assistant = turn.assistant;
  return {
    // The authoritative thread id of the committed turn, never re-derived from the request. For a
    // brand-new conversation this is the deterministic `ct_` id the ledger already holds; for an
    // existing conversation it is that same persisted thread id.
    threadId: turn.thread.id,
    assistantMessageId: assistant.id,
    turnId: turn.user.id,
    finishKind,
    sources: assistant.sources ?? [],
    proposals: assistant.proposal ? [assistant.proposal] : [],
    // Direct Companion V2 issues no action capabilities; an empty list is the truthful value.
    actionCapabilities: [],
    ...(usage ? { usage } : {}),
  };
}

/**
 * Append `final` from committed ids only after the attempt ledger is already `final` and linked
 * to exactly this turn and thread. Replays with a fresh broker do nothing (no fabricated history).
 */
export function publishCompanionStreamFinalBestEffort(
  broker: CompanionTurnStreamBroker | undefined,
  attemptStore: CompanionAttemptStore | undefined,
  requestId: string,
  turn: CompanionTurn,
): boolean {
  if (!broker || !attemptStore) return false;
  try {
    const attempt = attemptStore.getByRequestId(requestId);
    if (!attempt || attempt.state !== "final") return false;
    if (attempt.threadId !== turn.thread.id) return false;
    if (attempt.assistantMessageId !== turn.assistant.id || attempt.turnId !== turn.user.id) return false;
    const run = attemptStore.getModelRun(attempt.id);
    return appendCompanionStreamFinal(
      broker,
      attempt.id,
      companionStreamFinalInput(turn, attempt.finishKind ?? "stop", usageFromCompanionModelRun(run)),
    );
  } catch {
    return false;
  }
}
