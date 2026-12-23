/**
 * Phase II P4 — in-memory one-time session-open tickets and the owner-renderer bridge board.
 *
 * The desktop pet cannot call DSH's renderer (`uiWorkspace.openSession`) directly. This module is
 * the host-side state between the two trusted halves:
 *  - `DesktopPresenceExporter` mints one ticket per active session-alert presence item and puts
 *    only the opaque ticket string on that presence item (`openTicket`);
 *  - the pairing-bearer caller exchanges the ticket at `POST /v1/session-open` for a pending
 *    open request (one-time; a same-`nonce` retry returns the same request id);
 *  - the owner-only long-poll in `companion-session-open-routes.ts` hands that request to the
 *    DSH renderer, which reports one fixed outcome back.
 *
 * Nothing here touches DSH session state, a database, the network or a model. It is deliberately
 * memory-only: a host restart forgets every ticket and request (and that is a safe refusal).
 * The ticket record is indexed by SHA-256 only. The short plaintext lease kept for the presence
 * projection is in memory too and never logged, persisted or exposed on an owner route.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { isSafeHostSessionId } from "../domain/session-alert-view.ts";

/** Ticket lifetime is at most five minutes (300 s), per the P4 contract. */
export const SESSION_OPEN_TICKET_TTL_MS = 300_000;
/** A still-active ticket this close to expiry is re-minted by the next presence refresh. */
export const SESSION_OPEN_TICKET_RENEW_MS = 60_000;
/** A pending open request that is neither picked up nor answered becomes expired. */
export const SESSION_OPEN_REQUEST_TTL_MS = 300_000;
/** A delivered request the renderer never answers is failed after this long. */
export const SESSION_OPEN_RENDERER_TIMEOUT_MS = 10_000;
/** A pending request nobody picks up is failed after this long. */
export const SESSION_OPEN_NO_RENDERER_TIMEOUT_MS = 30_000;
export const SESSION_OPEN_MAX_PENDING_REQUESTS = 32;
export const SESSION_OPEN_MAX_TICKETS = 512;
export const SESSION_OPEN_WINDOW_ID_RE = /^[A-Za-z0-9._:-]{8,128}$/;
export const SESSION_OPEN_TICKET_RE = /^[A-Za-z0-9_-]{43}$/;
export const SESSION_OPEN_NONCE_RE = /^[A-Za-z0-9._:-]{8,128}$/;

/** The only outcome values a renderer may report. */
export const SESSION_OPEN_OUTCOMES = Object.freeze(["opened", "missing", "unavailable", "error"] as const);
export type SessionOpenOutcome = (typeof SESSION_OPEN_OUTCOMES)[number];

export function isSessionOpenOutcome(value: unknown): value is SessionOpenOutcome {
  return typeof value === "string" && (SESSION_OPEN_OUTCOMES as readonly string[]).includes(value);
}

export type SessionOpenTicketState = "issued" | "claimed" | "expired";
export type SessionOpenRequestState = "pending" | "delivered" | "opened" | "failed" | "expired";

/** The non-secret facts a ticket is bound to (all stay host-side except the ticket string). */
export interface SessionOpenTicketFacts {
  readonly ticketId: string;
  readonly sessionId: string;
  readonly alertId: string;
  readonly alertRevision: number;
  readonly sourceRevision: string;
  readonly clientId: string;
  readonly serverInstanceId: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
}

export interface SessionOpenTicketIssueInput {
  readonly sessionId: string;
  readonly alertId: string;
  readonly alertRevision: number;
  readonly sourceRevision: string;
  readonly clientId: string;
}

export interface SessionOpenTicketLease {
  readonly ticket: string;
  readonly ticketId: string;
  readonly expiresAt: number;
}

export type SessionOpenTicketRedeemCode =
  | "TICKET_UNKNOWN"
  | "TICKET_EXPIRED"
  | "TICKET_USED"
  | "CLIENT_MISMATCH"
  | "STALE_REVISION"
  | "SESSION_ARCHIVED"
  | "QUEUE_FULL";

export type SessionOpenTicketRedeemResult =
  | {
      readonly ok: true;
      readonly requestId: string;
      readonly status: "pending" | "opened" | "failed";
      /** True when an earlier redemption with the same nonce produced this same result. */
      readonly duplicate: boolean;
    }
  | { readonly ok: false; readonly code: SessionOpenTicketRedeemCode };

export interface SessionOpenRequestView {
  readonly requestId: string;
  readonly sessionId: string;
  readonly expiresAt: number;
}

export interface SessionOpenRequestSnapshot extends SessionOpenRequestView {
  readonly state: SessionOpenRequestState;
  readonly createdAt: number;
  readonly deliveredAt?: number;
  readonly deliveredWindowId?: string;
  readonly outcome?: SessionOpenOutcome;
  readonly failure?: "renderer_timeout" | "no_renderer";
}

export type SessionOpenResultCode =
  | "REQUEST_UNKNOWN"
  | "REQUEST_NOT_DELIVERED"
  | "REQUEST_ALREADY_FINAL"
  | "WRONG_WINDOW";

export type SessionOpenReportResult =
  | { readonly ok: true; readonly duplicate: boolean; readonly state: "opened" | "failed" }
  | { readonly ok: false; readonly code: SessionOpenResultCode };

export interface SessionOpenTicketStoreOptions {
  readonly now?: () => number;
  /** Defaults to a random UUID; the exporter passes its snapshot serverInstanceId. */
  readonly serverInstanceId?: string;
  readonly ttlMs?: number;
  readonly requestTtlMs?: number;
  readonly rendererTimeoutMs?: number;
  readonly noRendererTimeoutMs?: number;
  readonly maxPendingRequests?: number;
  readonly maxTickets?: number;
  /**
   * Re-checked at redemption: the alert must still be active with the same `revision`
   * (`STALE_REVISION` otherwise). The boot wiring supplies a lookup on DshSessionAlerts.
   */
  readonly isAlertCurrent?: (ticket: SessionOpenTicketFacts) => boolean;
  /** Re-checked at redemption: an archived session is refused without un-archiving it. */
  readonly isSessionArchived?: (sessionId: string) => boolean;
}

interface StoredTicket extends SessionOpenTicketFacts {
  readonly ticketHash: string;
  state: SessionOpenTicketState;
  claimedAt?: number;
  claimedNonce?: string;
  requestId?: string;
}

interface StoredRequest {
  readonly requestId: string;
  readonly sessionId: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  state: SessionOpenRequestState;
  deliveredAt?: number;
  deliveredWindowId?: string;
  outcome?: SessionOpenOutcome;
  failure?: "renderer_timeout" | "no_renderer";
}

interface Waiter {
  readonly windowId?: string;
  readonly finish: (value: SessionOpenRequestView | null) => void;
}

function ticketHashOf(ticket: string): string {
  return createHash("sha256").update(ticket, "utf8").digest("hex");
}

function bounded(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(value)));
}

/**
 * Ticket store plus the pending open-request board. All methods are synchronous except the
 * long-poll wait; everything is in process memory and is lost on a host restart (by design).
 */
export class SessionOpenTicketStore {
  readonly serverInstanceId: string;
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly requestTtlMs: number;
  private readonly rendererTimeoutMs: number;
  private readonly noRendererTimeoutMs: number;
  private readonly maxPendingRequests: number;
  private readonly maxTickets: number;
  private readonly isAlertCurrent?: (ticket: SessionOpenTicketFacts) => boolean;
  private readonly isSessionArchived?: (sessionId: string) => boolean;
  private readonly tickets = new Map<string, StoredTicket>();
  private readonly leases = new Map<string, SessionOpenTicketLease>();
  private readonly requests = new Map<string, StoredRequest>();
  private readonly waiters: Waiter[] = [];

  constructor(options: SessionOpenTicketStoreOptions = {}) {
    this.now = options.now ?? Date.now;
    this.serverInstanceId = options.serverInstanceId ?? randomUUID();
    this.ttlMs = bounded(options.ttlMs, SESSION_OPEN_TICKET_TTL_MS, 1, SESSION_OPEN_TICKET_TTL_MS);
    this.requestTtlMs = bounded(options.requestTtlMs, SESSION_OPEN_REQUEST_TTL_MS, 1, SESSION_OPEN_REQUEST_TTL_MS);
    this.rendererTimeoutMs = bounded(options.rendererTimeoutMs, SESSION_OPEN_RENDERER_TIMEOUT_MS, 1, 60_000);
    this.noRendererTimeoutMs = bounded(options.noRendererTimeoutMs, SESSION_OPEN_NO_RENDERER_TIMEOUT_MS, 1, 60_000);
    this.maxPendingRequests = bounded(options.maxPendingRequests, SESSION_OPEN_MAX_PENDING_REQUESTS, 1, 512);
    this.maxTickets = bounded(options.maxTickets, SESSION_OPEN_MAX_TICKETS, 1, 4096);
    if (options.isAlertCurrent) this.isAlertCurrent = options.isAlertCurrent;
    if (options.isSessionArchived) this.isSessionArchived = options.isSessionArchived;
  }

  /** Number of ticket records still held (including expired tombstones until cleanup). */
  get size(): number {
    return this.tickets.size;
  }

  /** Number of request records (any state). */
  get requestCount(): number {
    return this.requests.size;
  }

  /**
   * Mint one ticket. The returned plaintext is the only copy that leaves this method; records store
   * only its SHA-256 hash. Callers must be trusted host code (presence projection).
   */
  issue(input: SessionOpenTicketIssueInput): SessionOpenTicketLease {
    if (!isSafeHostSessionId(input.sessionId)) throw new TypeError("session-open: unsafe sessionId");
    if (typeof input.alertId !== "string" || input.alertId.length === 0 || input.alertId.length > 512) {
      throw new TypeError("session-open: invalid alertId");
    }
    if (!Number.isInteger(input.alertRevision) || input.alertRevision < 0) {
      throw new TypeError("session-open: invalid alertRevision");
    }
    if (typeof input.sourceRevision !== "string" || input.sourceRevision.length === 0) {
      throw new TypeError("session-open: invalid sourceRevision");
    }
    if (typeof input.clientId !== "string" || input.clientId.trim().length === 0) {
      throw new TypeError("session-open: invalid clientId");
    }
    this.cleanup();
    const now = this.now();
    const ticket = randomBytes(32).toString("base64url");
    const ticketId = `sot_${randomBytes(8).toString("hex")}`;
    const facts: SessionOpenTicketFacts = Object.freeze({
      ticketId,
      sessionId: input.sessionId,
      alertId: input.alertId,
      alertRevision: input.alertRevision,
      sourceRevision: input.sourceRevision,
      clientId: input.clientId.trim(),
      serverInstanceId: this.serverInstanceId,
      issuedAt: now,
      expiresAt: now + this.ttlMs,
    });
    this.tickets.set(ticketHashOf(ticket), { ...facts, ticketHash: ticketHashOf(ticket), state: "issued" });
    this.pruneTickets(now);
    return Object.freeze({ ticket, ticketId, expiresAt: facts.expiresAt });
  }

  /**
   * Slot-stable issuance used by the presence projection: the same active alert/revision keeps
   * the same ticket until it is near expiry (or claimed). This keeps `/v1/snapshot` byte-stable
   * for unchanged alerts and never re-mints on every refresh.
   */
  issueForSlot(slotKey: string, input: SessionOpenTicketIssueInput): SessionOpenTicketLease {
    this.cleanup();
    const lease = this.leases.get(slotKey);
    if (lease) {
      const record = this.tickets.get(ticketHashOf(lease.ticket));
      const live = record !== undefined && record.state !== "expired" && this.now() < record.expiresAt;
      const renewWindow = Math.min(SESSION_OPEN_TICKET_RENEW_MS, Math.floor(this.ttlMs / 2));
      const usable = live && (record.state === "claimed" || record.expiresAt - this.now() > renewWindow);
      if (usable) return lease;
      this.leases.delete(slotKey);
    }
    const issued = this.issue(input);
    this.leases.set(slotKey, issued);
    return issued;
  }

  /** Redeem one ticket for a pending open request. Synchronous: check + claim is one tick. */
  redeem(input: { readonly ticket: string; readonly clientId: string; readonly nonce: string }): SessionOpenTicketRedeemResult {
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
      if (record.claimedNonce !== input.nonce || !record.requestId) return { ok: false, code: "TICKET_USED" };
      const request = this.requests.get(record.requestId);
      return { ok: true, requestId: record.requestId, status: this.statusOf(request), duplicate: true };
    }
    if (this.isAlertCurrent && !this.isAlertCurrent(record)) return { ok: false, code: "STALE_REVISION" };
    if (this.isSessionArchived && this.isSessionArchived(record.sessionId)) return { ok: false, code: "SESSION_ARCHIVED" };
    if (this.pendingCount() >= this.maxPendingRequests) return { ok: false, code: "QUEUE_FULL" };
    const requestId = `sor_${randomBytes(16).toString("base64url")}`;
    const request: StoredRequest = {
      requestId,
      sessionId: record.sessionId,
      createdAt: now,
      expiresAt: now + this.requestTtlMs,
      state: "pending",
    };
    this.requests.set(requestId, request);
    record.state = "claimed";
    record.claimedAt = now;
    record.claimedNonce = input.nonce;
    record.requestId = requestId;
    this.dispatch();
    return { ok: true, requestId, status: "pending", duplicate: false };
  }

  /**
   * Long-poll for the next pending open request (owner-renderer bridge). Returns at most one
   * request; the chosen request becomes `delivered` to the calling window. `null` means timeout.
   */
  waitForRequest(options: { readonly waitMs: number; readonly windowId?: string; readonly signal?: AbortSignal }): Promise<SessionOpenRequestView | null> {
    this.cleanup();
    const immediate = this.takePending(options.windowId);
    if (immediate) return Promise.resolve(immediate);
    const waitMs = Math.max(0, Math.min(25_000, Math.trunc(options.waitMs)));
    if (waitMs === 0 || options.signal?.aborted) return Promise.resolve(null);
    return new Promise<SessionOpenRequestView | null>((resolve) => {
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      const waiter: Waiter = {
        ...(options.windowId !== undefined ? { windowId: options.windowId } : {}),
        finish: (value) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          options.signal?.removeEventListener("abort", onAbort);
          const index = this.waiters.indexOf(waiter);
          if (index >= 0) this.waiters.splice(index, 1);
          resolve(value);
        },
      };
      const onAbort = (): void => waiter.finish(null);
      options.signal?.addEventListener("abort", onAbort, { once: true });
      this.waiters.push(waiter);
      timer = setTimeout(() => waiter.finish(null), waitMs);
      timer.unref?.();
      // The request may have become pending after the immediate check above and before this
      // waiter was queued only if some await existed; there is none in this synchronous section.
    });
  }

  /** The renderer reports one fixed outcome for the request it just received. */
  reportResult(input: { readonly requestId: string; readonly outcome: SessionOpenOutcome; readonly windowId?: string }): SessionOpenReportResult {
    this.cleanup();
    const request = this.requests.get(input.requestId);
    if (!request) return { ok: false, code: "REQUEST_UNKNOWN" };
    if (request.state === "opened" || request.state === "failed" || request.state === "expired") {
      const same = (request.state === "opened" && input.outcome === "opened")
        || (request.state === "failed" && request.outcome === input.outcome);
      return same ? { ok: true, duplicate: true, state: request.state === "opened" ? "opened" : "failed" } : { ok: false, code: "REQUEST_ALREADY_FINAL" };
    }
    if (request.state === "pending") return { ok: false, code: "REQUEST_NOT_DELIVERED" };
    if (input.windowId !== undefined && request.deliveredWindowId !== undefined && input.windowId !== request.deliveredWindowId) {
      return { ok: false, code: "WRONG_WINDOW" };
    }
    if (input.outcome === "opened") {
      request.state = "opened";
    } else {
      request.state = "failed";
      request.outcome = input.outcome;
    }
    return { ok: true, duplicate: false, state: request.state === "opened" ? "opened" : "failed" };
  }

  getRequest(requestId: string): SessionOpenRequestSnapshot | undefined {
    this.cleanup();
    const request = this.requests.get(requestId);
    if (!request) return undefined;
    return Object.freeze({
      requestId: request.requestId,
      sessionId: request.sessionId,
      state: request.state,
      createdAt: request.createdAt,
      expiresAt: request.expiresAt,
      ...(request.deliveredAt !== undefined ? { deliveredAt: request.deliveredAt } : {}),
      ...(request.deliveredWindowId !== undefined ? { deliveredWindowId: request.deliveredWindowId } : {}),
      ...(request.outcome !== undefined ? { outcome: request.outcome } : {}),
      ...(request.failure !== undefined ? { failure: request.failure } : {}),
    });
  }

  /** Read a ticket's non-secret state for tests/diagnostics. Never returns the plaintext ticket. */
  inspectTicket(ticket: string): { readonly state: SessionOpenTicketState; readonly ticketId: string; readonly expiresAt: number } | undefined {
    this.cleanup();
    const record = this.tickets.get(ticketHashOf(ticket));
    if (!record) return undefined;
    return Object.freeze({ state: record.state, ticketId: record.ticketId, expiresAt: record.expiresAt });
  }

  /** Transition expired tickets and timed-out requests; drop ancient records and leases. */
  cleanup(): void {
    const now = this.now();
    for (const record of this.tickets.values()) {
      if (record.state === "issued" && now >= record.expiresAt) record.state = "expired";
    }
    for (const request of this.requests.values()) {
      if (request.state === "pending" || request.state === "delivered") {
        if (now >= request.expiresAt) {
          request.state = "expired";
        } else if (request.state === "pending" && now - request.createdAt >= this.noRendererTimeoutMs) {
          request.state = "failed";
          request.failure = "no_renderer";
        } else if (request.state === "delivered" && now - (request.deliveredAt ?? request.createdAt) >= this.rendererTimeoutMs) {
          request.state = "failed";
          request.failure = "renderer_timeout";
        }
      }
    }
    for (const [slotKey, lease] of [...this.leases]) {
      const record = this.tickets.get(ticketHashOf(lease.ticket));
      if (!record || record.state === "expired" || now >= record.expiresAt) this.leases.delete(slotKey);
    }
    this.pruneTickets(now);
  }

  /** Forget everything (host dispose). Waiters time out naturally; nothing else holds state. */
  clear(): void {
    this.tickets.clear();
    this.leases.clear();
    this.requests.clear();
    for (const waiter of [...this.waiters]) waiter.finish(null);
  }

  private statusOf(request: StoredRequest | undefined): "pending" | "opened" | "failed" {
    if (!request) return "pending";
    if (request.state === "opened") return "opened";
    if (request.state === "failed" || request.state === "expired") return "failed";
    return "pending";
  }

  private pendingCount(): number {
    let count = 0;
    for (const request of this.requests.values()) {
      if (request.state === "pending" || request.state === "delivered") count += 1;
    }
    return count;
  }

  private takePending(windowId?: string): SessionOpenRequestView | null {
    for (const request of this.requests.values()) {
      if (request.state !== "pending") continue;
      request.state = "delivered";
      request.deliveredAt = this.now();
      if (windowId !== undefined) request.deliveredWindowId = windowId;
      return Object.freeze({ requestId: request.requestId, sessionId: request.sessionId, expiresAt: request.expiresAt });
    }
    return null;
  }

  private dispatch(): void {
    for (let index = 0; index < this.waiters.length; index += 1) {
      const waiter = this.waiters[index]!;
      const view = this.takePending(waiter.windowId);
      if (!view) return;
      this.waiters.splice(index, 1);
      index -= 1;
      queueMicrotask(() => waiter.finish(view));
    }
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
