/**
 * Phase II P4-A1 — per-request gate for the waiting_answer one-click answer slice.
 *
 * Registered on QuestionRouterController.setHumanQuestionGate: called only for requests that
 * the router already decided to pass to the human (never for Leader/PM intercepted or
 * auto-answered questions). It recognises nothing but the narrow single-question, single-select
 * snapshot, saves that request's agent/callId/questions, and returns a promise that settles
 * with the SAME `{answers:[{id, selected:[label]}]}` shape DSH's own question UI would give.
 *
 * The gate never answers by itself: only SessionAnswerTicketStore.redeem() (after the answer
 * ticket and every bound fact checked out) may call `answer()` once. Every other path leaves
 * the original human prompt promise in place. No ticket is ever stored here; no state is
 * persisted.
 */
import { extractHostSessionId } from "../app/host-session-identity.ts";
import {
  summarizeQuestions,
  type UserQuestionRequestInput,
} from "./dsh-session-alerts.ts";
import {
  SESSION_ANSWER_MAX_OPTIONS,
  SESSION_ANSWER_MIN_OPTIONS,
  sessionAnswerQuestionDigest,
} from "./session-answer-tickets.ts";
import type { HumanQuestionPassObservation } from "./question-waterfall.ts";

export interface SessionAnswerGateAnswerInput {
  readonly sessionId: string;
  readonly pendingRef: string;
  readonly questionDigest: string;
  readonly questionId: string;
  readonly choice: number;
}

export type SessionAnswerGateAnswerResult =
  | { readonly ok: true; readonly questionId: string; readonly label: string }
  | { readonly ok: false; readonly code: "NO_PENDING_REQUEST" | "CHOICE_INVALID" };

export interface SessionAnswerGateReceipt {
  readonly sessionId: string;
  readonly pendingRef: string;
  readonly questionDigest: string;
  readonly questionId: string;
  readonly label: string;
  readonly choice: number;
}

interface GateEntry {
  readonly sessionId: string;
  readonly pendingRef: string;
  readonly questionDigest: string;
  readonly questionId: string;
  readonly optionLabels: readonly string[];
  readonly agent: unknown;
  readonly callId: string | undefined;
  readonly questions: readonly unknown[];
  readonly resolve: (value: unknown) => void;
  readonly cleanup: () => void;
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

/** Mirrors DshSessionAlerts' stablePendingRef priority: callId, wait.callId, timeoutId, timeout.id, timeout.callId. */
function pendingRefOf(request: Record<string, unknown>): string | undefined {
  const wait = request.wait !== null && typeof request.wait === "object" ? (request.wait as Record<string, unknown>) : undefined;
  const timeout = request.timeout !== null && typeof request.timeout === "object" ? (request.timeout as Record<string, unknown>) : undefined;
  return nonEmpty(request.callId)
    ?? nonEmpty(wait?.callId)
    ?? nonEmpty(request.timeoutId)
    ?? nonEmpty(timeout?.id)
    ?? nonEmpty(timeout?.callId);
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  try {
    return value !== null && (typeof value === "object" || typeof value === "function")
      && typeof (value as { then?: unknown }).then === "function";
  } catch {
    return false;
  }
}

/**
 * One gate for the whole host. `offer(observation)` is the QuestionRouterController hook;
 * `answer(input)` is called by SessionAnswerTicketStore after its full ticket validation.
 */
export class SessionAnswerGate {
  private readonly entries = new Set<GateEntry>();
  private readonly receiptList: SessionAnswerGateReceipt[] = [];

  get size(): number {
    return this.entries.size;
  }

  get receipts(): readonly SessionAnswerGateReceipt[] {
    return this.receiptList;
  }

  /**
   * Called for every pass-to-human observation. Returns a promise that races the original
   * human answer with the ticket gate when (and only when) the snapshot is the eligible
   * single-question single-select shape; otherwise returns undefined and changes nothing.
   */
  offer(observation: HumanQuestionPassObservation): unknown | undefined {
    let request: Record<string, unknown> | undefined;
    try {
      request = observation.request !== null && typeof observation.request === "object"
        ? (observation.request as Record<string, unknown>)
        : undefined;
    } catch {
      return undefined;
    }
    if (!request) return undefined;
    const sessionId = extractHostSessionId(observation.request) ?? undefined;
    if (!sessionId) return undefined;
    const pendingRef = pendingRefOf(request);
    if (!pendingRef) return undefined;
    let rawQuestions: unknown;
    try {
      rawQuestions = request.questions;
    } catch {
      return undefined;
    }
    if (!Array.isArray(rawQuestions) || rawQuestions.length !== 1) return undefined;
    const summary = summarizeQuestions({
      sessionId,
      questions: rawQuestions as UserQuestionRequestInput["questions"],
    });
    if (summary.questionCount !== 1 || summary.truncated || summary.questions.length !== 1) return undefined;
    const question = summary.questions[0]!;
    if (question.multiSelect) return undefined;
    if (question.options.length < SESSION_ANSWER_MIN_OPTIONS || question.options.length > SESSION_ANSWER_MAX_OPTIONS) return undefined;
    if (typeof question.id !== "string" || question.id.length === 0) return undefined;
    if (!isThenable(observation.result)) return undefined;

    let resolveGate: (value: unknown) => void = () => {};
    const gatePromise = new Promise<unknown>((resolve) => { resolveGate = resolve; });
    let removeAbort = (): void => {};
    const entry: GateEntry = {
      sessionId,
      pendingRef,
      questionDigest: sessionAnswerQuestionDigest(summary.questions),
      questionId: question.id,
      optionLabels: Object.freeze([...question.options]),
      agent: request.agent,
      callId: typeof request.wait === "object" && request.wait !== null
        ? nonEmpty((request.wait as Record<string, unknown>).callId)
        : undefined,
      questions: summary.questions,
      resolve: resolveGate,
      cleanup: () => { try { removeAbort(); } catch { /* ignore */ } },
    };
    this.entries.add(entry);
    try {
      void Promise.resolve(observation.result).then(
        () => { this.entries.delete(entry); },
        () => { this.entries.delete(entry); },
      );
    } catch { /* ignore */ }
    try {
      const signal = observation.signal as undefined | {
        aborted?: boolean;
        addEventListener?: (type: string, listener: () => void, options?: unknown) => unknown;
        removeEventListener?: (type: string, listener: () => void) => unknown;
      };
      if (signal && signal.aborted !== true && typeof signal.addEventListener === "function") {
        const onAbort = (): void => { this.entries.delete(entry); };
        signal.addEventListener("abort", onAbort, { once: true });
        removeAbort = () => { signal.removeEventListener?.("abort", onAbort); };
      }
    } catch { /* no abort signal is fine */ }
    return Promise.race([Promise.resolve(observation.result), gatePromise]);
  }

  /**
   * The single answer path: the ticket store calls this after ticket binding validation.
   * Deletes the entry before resolving: a second call finds nothing (exactly-once).
   */
  answer(input: SessionAnswerGateAnswerInput): SessionAnswerGateAnswerResult {
    for (const entry of [...this.entries]) {
      if (
        entry.sessionId !== input.sessionId
        || entry.pendingRef !== input.pendingRef
        || entry.questionDigest !== input.questionDigest
        || entry.questionId !== input.questionId
      ) continue;
      if (!Number.isInteger(input.choice) || input.choice < 0 || input.choice >= entry.optionLabels.length) {
        return { ok: false, code: "CHOICE_INVALID" };
      }
      const label = entry.optionLabels[input.choice]!;
      this.entries.delete(entry);
      entry.cleanup();
      this.receiptList.push(Object.freeze({
        sessionId: entry.sessionId,
        pendingRef: entry.pendingRef,
        questionDigest: entry.questionDigest,
        questionId: entry.questionId,
        label,
        choice: input.choice,
      }));
      entry.resolve({ answers: [{ id: entry.questionId, selected: [label] }] });
      return { ok: true, questionId: entry.questionId, label };
    }
    return { ok: false, code: "NO_PENDING_REQUEST" };
  }

  clear(): void {
    for (const entry of [...this.entries]) entry.cleanup();
    this.entries.clear();
    this.receiptList.length = 0;
  }
}
