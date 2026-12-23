/**
 * Phase II P4-A1 — in-memory one-time session-answer tickets.
 *
 * A waiting_answer session alert may offer a narrow one-click answer only when it is exactly
 * one single-select question with 2..12 options, an untruncated question snapshot and a
 * non-empty pendingRef. `DesktopPresenceExporter` then adds `answerTicket` (plus the exact
 * question/option snapshot the digest covers) to that presence item. The paired desktop pet
 * posts the chosen option back to `POST /v1/session-answer`; the store validates the ticket
 * and hands one choice to the per-request gate that resolves the original
 * `user-questions/request` promise the DSH UI was waiting on.
 *
 * Everything is memory-only: a host restart forgets every ticket (safe refusal). Records are
 * indexed by SHA-256 only. No ticket, question text or answer is written to disk or logs.
 * This store is completely independent from SessionOpenTicketStore (never reused).
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { isSafeHostSessionId } from "../domain/session-alert-view.ts";
import type { SessionAlert, SessionAlertQuestion, WaitingAnswerSessionAlert } from "./dsh-session-alerts.ts";

/** Ticket lifetime is at most two minutes (120 s), per the P4-A1 contract. */
export const SESSION_ANSWER_TICKET_TTL_MS = 120_000;
/** A still-active ticket this close to expiry is re-minted by the next presence refresh. */
export const SESSION_ANSWER_TICKET_RENEW_MS = 30_000;
export const SESSION_ANSWER_MAX_TICKETS = 512;
export const SESSION_ANSWER_TICKET_RE = /^[A-Za-z0-9_-]{43}$/;
export const SESSION_ANSWER_NONCE_RE = /^[A-Za-z0-9._:-]{8,128}$/;
export const SESSION_ANSWER_MIN_OPTIONS = 2;
export const SESSION_ANSWER_MAX_OPTIONS = 12;

/** The one narrow eligible shape: waiting_answer, exactly 1 question, single-select, 2..12 options. */
export function isSessionAnswerEligible(alert: SessionAlert): alert is WaitingAnswerSessionAlert {
  if (alert.kind !== "waiting_answer" || alert.status !== "active") return false;
  if (!isSafeHostSessionId(alert.sessionId)) return false;
  if (alert.questionCount !== 1 || alert.truncated) return false;
  if (alert.questions.length !== 1) return false;
  const question = alert.questions[0];
  if (!question || question.multiSelect) return false;
  if (question.options.length < SESSION_ANSWER_MIN_OPTIONS || question.options.length > SESSION_ANSWER_MAX_OPTIONS) return false;
  if (typeof question.id !== "string" || question.id.length === 0) return false;
  if (typeof alert.pendingRef !== "string" || alert.pendingRef.length === 0) return false;
  return true;
}

/**
 * Digest of the FULL question snapshot (id/header/question/options/multiSelect, original order).
 * Computed host-side from the complete SessionAlert, never from the flattened presence summary.
 */
export function sessionAnswerQuestionDigest(questions: readonly SessionAlertQuestion[]): string {
  const canonical = questions.map((q) => ({
    id: q.id ?? null,
    header: q.header ?? null,
    question: q.question,
    options: [...q.options],
    multiSelect: q.multiSelect,
  }));
  return createHash("sha256").update(JSON.stringify(canonical), "utf8").digest("hex");
}

export interface SessionAnswerTicketFacts {
  readonly ticketId: string;
  readonly sessionId: string;
  readonly alertId: string;
  readonly alertRevision: number;
  readonly sourceRevision: string;
  readonly clientId: string;
  readonly serverInstanceId: string;
  readonly pendingRef: string;
  readonly questionDigest: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
}

export interface SessionAnswerTicketIssueInput {
  readonly sessionId: string;
  readonly alertId: string;
  readonly alertRevision: number;
  readonly sourceRevision: string;
  readonly clientId: string;
  readonly pendingRef: string;
  readonly questionDigest: string;
  readonly questionId: string;
  readonly optionLabels: readonly string[];
}

export interface SessionAnswerTicketLease {
  readonly ticket: string;
  readonly ticketId: string;
  readonly expiresAt: number;
}

export type SessionAnswerTicketState = "issued" | "claimed" | "expired";

export type SessionAnswerTicketRedeemCode =
  | "TICKET_UNKNOWN"
  | "TICKET_EXPIRED"
  | "TICKET_USED"
  | "CLIENT_MISMATCH"
  | "STALE_REVISION"
  | "CHOICE_INVALID"
  | "ANSWER_UNAVAILABLE";

export type SessionAnswerTicketRedeemResult =
  | { readonly ok: true; readonly requestId: string; readonly duplicate: boolean }
  | { readonly ok: false; readonly code: SessionAnswerTicketRedeemCode };

export interface SessionAnswerDispatchInput {
  readonly ticketId: string;
  readonly sessionId: string;
  readonly alertId: string;
  readonly alertRevision: number;
  readonly pendingRef: string;
  readonly questionDigest: string;
  readonly questionId: string;
  readonly label: string;
  readonly choice: number;
}

export interface SessionAnswerRequestSnapshot {
  readonly requestId: string;
  readonly ticketId: string;
  readonly sessionId: string;
  readonly questionId: string;
  readonly label: string;
  readonly choice: number;
  readonly createdAt: number;
}

export interface SessionAnswerTicketStoreOptions {
  readonly now?: () => number;
  /** Defaults to a random UUID; the exporter passes its snapshot serverInstanceId. */
  readonly serverInstanceId?: string;
  readonly ttlMs?: number;
  readonly maxTickets?: number;
  /**
   * Re-checked at redemption: the alert must still be active with the same `revision`, and
   * the live question snapshot must still hash to the ticket's questionDigest.
   */
  readonly isAlertCurrent?: (ticket: SessionAnswerTicketFacts) => boolean;
  /** The per-request gate: returns true only when exactly one pending request took the choice. */
  readonly answer?: (input: SessionAnswerDispatchInput) => boolean;
}

interface StoredTicket extends SessionAnswerTicketFacts {
  readonly ticketHash: string;
  readonly questionId: string;
  readonly optionLabels: readonly string[];
  state: SessionAnswerTicketState;
  claimedAt?: number;
  claimedNonce?: string;
  claimedChoice?: number;
  requestId?: string;
}

function ticketHashOf(ticket: string): string {
  return createHash("sha256").update(ticket, "utf8").digest("hex");
}

function bounded(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(value)));
}

/** Build the ticket issue input from a complete SessionAlert, or undefined when ineligible. */
export function sessionAnswerIssueInputForAlert(
  alert: SessionAlert,
  sourceRevision: string,
  clientId: string,
): SessionAnswerTicketIssueInput | undefined {
  if (!isSessionAnswerEligible(alert)) return undefined;
  const question = alert.questions[0]!;
  return {
    sessionId: alert.sessionId,
    alertId: alert.id,
    alertRevision: alert.revision,
    sourceRevision,
    clientId,
    pendingRef: alert.pendingRef!,
    questionDigest: sessionAnswerQuestionDigest(alert.questions),
    questionId: question.id!,
    optionLabels: [...question.options],
  };
}

/**
 * Ticket store for the single-question waiting_answer answer action. Pure memory: no DB,
 * no timers, no model. All methods synchronous.
 */
export class SessionAnswerTicketStore {
  readonly serverInstanceId: string;
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly maxTickets: number;
  private readonly isAlertCurrent?: (ticket: SessionAnswerTicketFacts) => boolean;
  private readonly answer?: (input: SessionAnswerDispatchInput) => boolean;
  private readonly tickets = new Map<string, StoredTicket>();
  private readonly leases = new Map<string, SessionAnswerTicketLease>();
  private readonly requests = new Map<string, SessionAnswerRequestSnapshot>();

  constructor(options: SessionAnswerTicketStoreOptions = {}) {
    this.now = options.now ?? Date.now;
    this.serverInstanceId = options.serverInstanceId ?? randomUUID();
    this.ttlMs = bounded(options.ttlMs, SESSION_ANSWER_TICKET_TTL_MS, 1, SESSION_ANSWER_TICKET_TTL_MS);
    this.maxTickets = bounded(options.maxTickets, SESSION_ANSWER_MAX_TICKETS, 1, 4096);
    if (options.isAlertCurrent) this.isAlertCurrent = options.isAlertCurrent;
    if (options.answer) this.answer = options.answer;
  }

  get size(): number {
    return this.tickets.size;
  }

  get requestCount(): number {
    return this.requests.size;
  }

  issue(input: SessionAnswerTicketIssueInput): SessionAnswerTicketLease {
    if (!isSafeHostSessionId(input.sessionId)) throw new TypeError("session-answer: unsafe sessionId");
    if (typeof input.alertId !== "string" || input.alertId.length === 0 || input.alertId.length > 512) {
      throw new TypeError("session-answer: invalid alertId");
    }
    if (!Number.isInteger(input.alertRevision) || input.alertRevision < 0) throw new TypeError("session-answer: invalid alertRevision");
    if (typeof input.sourceRevision !== "string" || input.sourceRevision.length === 0) throw new TypeError("session-answer: invalid sourceRevision");
    if (typeof input.clientId !== "string" || input.clientId.trim().length === 0) throw new TypeError("session-answer: invalid clientId");
    if (typeof input.pendingRef !== "string" || input.pendingRef.length === 0) throw new TypeError("session-answer: invalid pendingRef");
    if (typeof input.questionDigest !== "string" || !/^[0-9a-f]{64}$/.test(input.questionDigest)) {
      throw new TypeError("session-answer: invalid questionDigest");
    }
    if (typeof input.questionId !== "string" || input.questionId.length === 0) throw new TypeError("session-answer: invalid questionId");
    if (
      !Array.isArray(input.optionLabels)
      || input.optionLabels.length < SESSION_ANSWER_MIN_OPTIONS
      || input.optionLabels.length > SESSION_ANSWER_MAX_OPTIONS
      || input.optionLabels.some((label) => typeof label !== "string" || label.length === 0)
    ) throw new TypeError("session-answer: invalid optionLabels");
    this.cleanup();
    const now = this.now();
    const ticket = randomBytes(32).toString("base64url");
    const ticketId = `sat_${randomBytes(8).toString("hex")}`;
    const facts: SessionAnswerTicketFacts = Object.freeze({
      ticketId,
      sessionId: input.sessionId,
      alertId: input.alertId,
      alertRevision: input.alertRevision,
      sourceRevision: input.sourceRevision,
      clientId: input.clientId.trim(),
      serverInstanceId: this.serverInstanceId,
      pendingRef: input.pendingRef,
      questionDigest: input.questionDigest,
      issuedAt: now,
      expiresAt: now + this.ttlMs,
    });
    const hash = ticketHashOf(ticket);
    this.tickets.set(hash, {
      ...facts,
      ticketHash: hash,
      questionId: input.questionId,
      optionLabels: Object.freeze([...input.optionLabels]),
      state: "issued",
    });
    this.pruneTickets(now);
    return Object.freeze({ ticket, ticketId, expiresAt: facts.expiresAt });
  }

  /** Slot-stable issuance: same active alert/revision keeps the same ticket until near expiry or claimed. */
  issueForSlot(slotKey: string, input: SessionAnswerTicketIssueInput): SessionAnswerTicketLease {
    this.cleanup();
    const lease = this.leases.get(slotKey);
    if (lease) {
      const record = this.tickets.get(ticketHashOf(lease.ticket));
      const live = record !== undefined && record.state !== "expired" && this.now() < record.expiresAt;
      const renewWindow = Math.min(SESSION_ANSWER_TICKET_RENEW_MS, Math.floor(this.ttlMs / 2));
      const usable = live && (record.state === "claimed" || record.expiresAt - this.now() > renewWindow);
      if (usable) return lease;
      this.leases.delete(slotKey);
    }
    const issued = this.issue(input);
    this.leases.set(slotKey, issued);
    return issued;
  }

  /** Redeem one ticket for exactly one choice (index into the ticket's own option snapshot). */
  redeem(input: { readonly ticket: string; readonly clientId: string; readonly nonce: string; readonly choice: number }): SessionAnswerTicketRedeemResult {
    this.cleanup();
    const now = this.now();
    const record = this.tickets.get(ticketHashOf(input.ticket));
    if (!record) return { ok: false, code: "TICKET_UNKNOWN" };
    if (record.serverInstanceId !== this.serverInstanceId) return { ok: false, code: "TICKET_UNKNOWN" };
    if (record.state === "expired" || now >= record.expiresAt) {
      record.state = "expired";
      return { ok: false, code: "TICKET_EXPIRED" };
    }
    if (record.clientId !== input.clientId.trim()) return { ok: false, code: "CLIENT_MISMATCH" };
    if (record.state === "claimed") {
      if (record.claimedNonce !== input.nonce || record.claimedChoice !== input.choice || !record.requestId) {
        return { ok: false, code: "TICKET_USED" };
      }
      return { ok: true, requestId: record.requestId, duplicate: true };
    }
    if (!Number.isInteger(input.choice) || input.choice < 0 || input.choice >= record.optionLabels.length) {
      return { ok: false, code: "CHOICE_INVALID" };
    }
    if (this.isAlertCurrent && !this.isAlertCurrent(record)) return { ok: false, code: "STALE_REVISION" };
    const label = record.optionLabels[input.choice]!;
    let accepted = false;
    try {
      accepted = this.answer ? this.answer({
        ticketId: record.ticketId,
        sessionId: record.sessionId,
        alertId: record.alertId,
        alertRevision: record.alertRevision,
        pendingRef: record.pendingRef,
        questionDigest: record.questionDigest,
        questionId: record.questionId,
        label,
        choice: input.choice,
      }) : false;
    } catch {
      accepted = false;
    }
    if (!accepted) return { ok: false, code: "ANSWER_UNAVAILABLE" };
    const requestId = `sar_${randomBytes(16).toString("base64url")}`;
    record.state = "claimed";
    record.claimedAt = now;
    record.claimedNonce = input.nonce;
    record.claimedChoice = input.choice;
    record.requestId = requestId;
    this.requests.set(requestId, Object.freeze({
      requestId,
      ticketId: record.ticketId,
      sessionId: record.sessionId,
      questionId: record.questionId,
      label,
      choice: input.choice,
      createdAt: now,
    }));
    return { ok: true, requestId, duplicate: false };
  }

  getRequest(requestId: string): SessionAnswerRequestSnapshot | undefined {
    return this.requests.get(requestId);
  }

  /** Non-secret ticket state for tests/diagnostics. Never returns the plaintext ticket. */
  inspectTicket(ticket: string): { readonly state: SessionAnswerTicketState; readonly ticketId: string; readonly expiresAt: number } | undefined {
    this.cleanup();
    const record = this.tickets.get(ticketHashOf(ticket));
    if (!record) return undefined;
    return Object.freeze({ state: record.state, ticketId: record.ticketId, expiresAt: record.expiresAt });
  }

  cleanup(): void {
    const now = this.now();
    for (const record of this.tickets.values()) {
      if (record.state === "issued" && now >= record.expiresAt) record.state = "expired";
    }
    for (const [slotKey, lease] of [...this.leases]) {
      const record = this.tickets.get(ticketHashOf(lease.ticket));
      if (!record || record.state === "expired" || now >= record.expiresAt) this.leases.delete(slotKey);
    }
    this.pruneTickets(now);
  }

  clear(): void {
    this.tickets.clear();
    this.leases.clear();
    this.requests.clear();
  }

  private pruneTickets(now: number): void {
    if (this.tickets.size <= this.maxTickets) return;
    const overflow = this.tickets.size - this.maxTickets;
    let removed = 0;
    for (const [hash, record] of this.tickets) {
      if (removed >= overflow) break;
      if (record.state !== "issued" || now >= record.expiresAt) {
        this.tickets.delete(hash);
        removed += 1;
      }
    }
  }
}
