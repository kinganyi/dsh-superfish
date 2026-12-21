/**
 * Narrow DesktopPresenceExporter adapter for the opt-in Context V2 turn stream.
 *
 * It exposes only what the loopback bridge needs: start a streaming ask, poll a broker reader
 * with a cursor, cancel one active attempt through the host-owned registry, and resume by
 * attempt id while the bounded buffer still remembers the session (including terminal buffers
 * until their TTL expires). Closing a handle releases nothing shared: the broker owns replay.
 */
import { CompanionError } from "../domain/companion.ts";
import { COMPANION_ATTEMPT_REASON_CODES, type CompanionAttemptReasonCode } from "../domain/companion-attempt.ts";
import type { CompanionStreamingAskHandle, HomeService } from "../app/home-service.ts";
import {
  CompanionAttemptRuntimeError,
  companionAttemptHttpStatus,
} from "../app/companion-attempt-runtime.ts";
import type {
  CompanionTurnCancellationRegistry,
  CompanionTurnStreamBroker,
} from "../app/companion-stream-broker.ts";
import {
  DesktopChatError,
  type DesktopChatRequest,
  type DesktopChatStreamHandle,
} from "./desktop-presence.ts";

export interface CompanionV2DesktopStreamAdapterOptions {
  readonly home: Pick<HomeService, "startStreamingAsk">;
  readonly broker: CompanionTurnStreamBroker;
  readonly cancellation: CompanionTurnCancellationRegistry;
}

export interface CompanionV2DesktopStreamCallbacks {
  readonly streamChat: (input: DesktopChatRequest, signal: AbortSignal) => Promise<DesktopChatStreamHandle>;
  readonly resumeChatStream: (attemptId: string, afterSeq: number) => DesktopChatStreamHandle | null;
}

const STREAM_UNAVAILABLE_MESSAGE = "SuperFish 流式对话暂时不可用，请稍后再试。";

function reasonCode(value: string | undefined): CompanionAttemptReasonCode {
  if (value === undefined) return "owner_cancelled";
  if ((COMPANION_ATTEMPT_REASON_CODES as readonly string[]).includes(value)) {
    return value as CompanionAttemptReasonCode;
  }
  throw new DesktopChatError(400, "CANCEL_INVALID", "取消请求无效。");
}

function streamStartError(error: unknown, signal: AbortSignal): unknown {
  if (error instanceof DesktopChatError) return error;
  if (error instanceof CompanionAttemptRuntimeError) {
    return new DesktopChatError(companionAttemptHttpStatus(error.code), error.code, error.message);
  }
  if (error instanceof CompanionError) {
    if (error.code === "CONFLICT") return new DesktopChatError(409, "STREAM_CONFLICT", error.message);
    if (error.code === "NOT_FOUND") return new DesktopChatError(404, "STREAM_NOT_FOUND", error.message);
    return new DesktopChatError(400, "STREAM_INVALID", error.message);
  }
  if (signal.aborted || (error instanceof Error && error.name === "AbortError")) {
    return new DesktopChatError(499, "ABORTED", "流式对话请求已取消");
  }
  return new DesktopChatError(502, "STREAM_UNAVAILABLE", STREAM_UNAVAILABLE_MESSAGE);
}

function makeReader(
  attemptId: string,
  broker: CompanionTurnStreamBroker,
  cancellation: CompanionTurnCancellationRegistry,
  done?: Promise<unknown>,
): DesktopChatStreamHandle {
  return {
    attemptId,
    readSince: (afterSeq: number, maxEvents?: number) => {
      const result = broker.readSince(
        attemptId,
        afterSeq,
        maxEvents === undefined ? undefined : { max: maxEvents },
      );
      return {
        events: result.events,
        nextSeq: result.nextSeq,
        terminal: result.terminal !== null,
        gap: result.gap,
      };
    },
    cancel: (reason?: string) => cancellation.cancel(attemptId, reasonCode(reason)),
    ...(done ? { done } : {}),
    // A reader owns no shared resource: the broker session and replay buffer stay alive.
    close: () => {},
  };
}

export function createCompanionV2DesktopStreamCallbacks(
  options: CompanionV2DesktopStreamAdapterOptions,
): CompanionV2DesktopStreamCallbacks {
  const { home, broker, cancellation } = options;
  return {
    async streamChat(input, signal): Promise<DesktopChatStreamHandle> {
      let started: CompanionStreamingAskHandle;
      try {
        started = home.startStreamingAsk(input, signal);
      } catch (error) {
        throw streamStartError(error, signal);
      }
      // Exporter attaches rejection handlers; this also protects direct adapter callers that
      // only consume `readSince` after the start call fails asynchronously.
      void started.done.catch(() => {});
      return makeReader(started.attemptId, broker, cancellation, started.done);
    },
    resumeChatStream(attemptId, afterSeq): DesktopChatStreamHandle | null {
      void afterSeq;
      // Do not sweep here: a due-but-still-known session must answer STREAM_EXPIRED rather
      // than looking unknown (404). `info()` lazily marks it expired without deleting it.
      if (broker.info(attemptId) === null) return null;
      return makeReader(attemptId, broker, cancellation);
    },
  };
}
