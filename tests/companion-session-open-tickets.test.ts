/**
 * Phase II P4 — SessionOpenTicketStore unit tests (pure memory, injected clock).
 * Covers the one-time ticket lifecycle, nonce idempotency, revision/archived guards,
 * the pending request board, the long-poll wait and every timeout transition.
 */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  SESSION_OPEN_NO_RENDERER_TIMEOUT_MS,
  SESSION_OPEN_RENDERER_TIMEOUT_MS,
  SESSION_OPEN_TICKET_TTL_MS,
  SessionOpenTicketStore,
  type SessionOpenTicketIssueInput,
} from "../src/host/session-open-tickets.ts";

const INPUT: SessionOpenTicketIssueInput = {
  sessionId: "session-abc-1",
  alertId: "turn:session-abc-1:1",
  alertRevision: 1,
  sourceRevision: "source-rev-1",
  clientId: "desktop-pet",
};
const NONCE = "nonce-aaaaaaaa";
const NONCE2 = "nonce-bbbbbbbb";

function makeStore(extra: Record<string, unknown> = {}) {
  let now = 1_000_000;
  const store = new SessionOpenTicketStore({ now: () => now, serverInstanceId: "instance-A", ...extra });
  return {
    store,
    advance(ms: number) { now += ms; return now; },
    now: () => now,
  };
}

function redeem(store: SessionOpenTicketStore, ticket: string, nonce = NONCE, clientId = "desktop-pet") {
  return store.redeem({ ticket, clientId, nonce });
}

describe("SessionOpenTicketStore — ticket shape and storage", () => {
  it("issues a 256-bit base64url ticket and stores only its SHA-256 hash (no plaintext in the record)", () => {
    const { store } = makeStore();
    const lease = store.issue(INPUT);
    expect(lease.ticket).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(lease.ticket, "base64url")).toHaveLength(32);
    const hash = createHash("sha256").update(lease.ticket, "utf8").digest("hex");
    const internal = store as unknown as { tickets: Map<string, unknown> };
    expect(internal.tickets.has(hash)).toBe(true);
    expect(internal.tickets.has(lease.ticket)).toBe(false);
    const dumped = JSON.stringify([...internal.tickets.values()]);
    expect(dumped).not.toContain(lease.ticket);
    expect(dumped).toContain(hash);
    const inspected = store.inspectTicket(lease.ticket);
    expect(inspected).toMatchObject({ state: "issued", ticketId: lease.ticketId });
    expect(JSON.stringify(inspected)).not.toContain(lease.ticket);
  });

  it("issueForSlot keeps one ticket per alert revision, renews near expiry, and never reuses an expired ticket", () => {
    const { store, advance } = makeStore();
    const first = store.issueForSlot("slot-1", INPUT);
    const same = store.issueForSlot("slot-1", INPUT);
    expect(same.ticket).toBe(first.ticket);
    advance(SESSION_OPEN_TICKET_TTL_MS - 60_000 + 1);
    const renewed = store.issueForSlot("slot-1", INPUT);
    expect(renewed.ticket).not.toBe(first.ticket);
    expect(renewed.expiresAt).toBeGreaterThan(first.expiresAt);
    advance(SESSION_OPEN_TICKET_TTL_MS);
    expect(store.inspectTicket(renewed.ticket)?.state).toBe("expired");
  });

  it("refuses an unsafe host session id at issuance instead of minting a ticket for it", () => {
    const { store } = makeStore();
    expect(() => store.issue({ ...INPUT, sessionId: "session bad/../x" })).toThrow();
    expect(() => store.issue({ ...INPUT, alertRevision: -1 })).toThrow();
    expect(store.size).toBe(0);
  });
});

describe("SessionOpenTicketStore — redemption negatives", () => {
  it("unknown, garbage and 256-char tickets are all TICKET_UNKNOWN and change no state", () => {
    const { store } = makeStore();
    for (const ticket of ["", "x".repeat(64), "x".repeat(256), "not-a-ticket", "\0bad"]) {
      expect(redeem(store, ticket).ok).toBe(false);
      expect(redeem(store, ticket)).toMatchObject({ code: "TICKET_UNKNOWN" });
    }
    expect(store.size).toBe(0);
    expect(store.requestCount).toBe(0);
  });

  it("expires exactly at the 300 s boundary: TICKET_EXPIRED and no request is created", () => {
    const { store, advance } = makeStore();
    const { ticket } = store.issue(INPUT);
    advance(SESSION_OPEN_TICKET_TTL_MS - 1);
    expect(store.inspectTicket(ticket)?.state).toBe("issued");
    advance(1);
    expect(redeem(store, ticket)).toMatchObject({ ok: false, code: "TICKET_EXPIRED" });
    expect(store.inspectTicket(ticket)?.state).toBe("expired");
    expect(store.requestCount).toBe(0);
  });

  it("rejects a wrong clientId with CLIENT_MISMATCH and leaves the ticket unused", () => {
    const { store } = makeStore();
    const { ticket } = store.issue(INPUT);
    expect(redeem(store, ticket, NONCE, "other-client")).toMatchObject({ ok: false, code: "CLIENT_MISMATCH" });
    expect(store.inspectTicket(ticket)?.state).toBe("issued");
    expect(redeem(store, ticket).ok).toBe(true);
  });

  it("a ticket from another serverInstance is TICKET_UNKNOWN", () => {
    const a = makeStore();
    const b = makeStore({ serverInstanceId: "instance-B" });
    const { ticket } = a.store.issue(INPUT);
    expect(redeem(b.store, ticket)).toMatchObject({ ok: false, code: "TICKET_UNKNOWN" });
    expect(redeem(a.store, ticket).ok).toBe(true);
  });

  it("replay with a different nonce is TICKET_USED; the same nonce is the same request (single request only)", () => {
    const { store } = makeStore();
    const { ticket } = store.issue(INPUT);
    const first = redeem(store, ticket, NONCE);
    expect(first).toMatchObject({ ok: true, status: "pending", duplicate: false });
    if (!first.ok) throw new Error("unreachable");
    const again = redeem(store, ticket, NONCE);
    expect(again).toMatchObject({ ok: true, requestId: first.requestId, status: "pending", duplicate: true });
    expect(redeem(store, ticket, NONCE2)).toMatchObject({ ok: false, code: "TICKET_USED" });
    expect(store.requestCount).toBe(1);
  });

  it("rechecks that the alert is still active at the same revision (STALE_REVISION), then can succeed again", () => {
    let current = true;
    const { store } = makeStore({ isAlertCurrent: () => current });
    const { ticket } = store.issue(INPUT);
    current = false;
    expect(redeem(store, ticket)).toMatchObject({ ok: false, code: "STALE_REVISION" });
    expect(store.inspectTicket(ticket)?.state).toBe("issued");
    current = true;
    expect(redeem(store, ticket).ok).toBe(true);
  });

  it("rechecks the archived session set at redemption (SESSION_ARCHIVED)", () => {
    const { store } = makeStore({ isSessionArchived: () => true });
    const { ticket } = store.issue(INPUT);
    expect(redeem(store, ticket)).toMatchObject({ ok: false, code: "SESSION_ARCHIVED" });
    expect(store.requestCount).toBe(0);
  });

  it("caps pending requests (QUEUE_FULL) without consuming the queued ticket", () => {
    const { store } = makeStore({ maxPendingRequests: 1 });
    const a = store.issue(INPUT).ticket;
    const b = store.issue({ ...INPUT, alertId: "alert-2" }).ticket;
    expect(redeem(store, a).ok).toBe(true);
    expect(redeem(store, b)).toMatchObject({ ok: false, code: "QUEUE_FULL" });
    expect(store.inspectTicket(b)?.state).toBe("issued");
  });

  it("clear() forgets tickets and requests (host restart semantics: TICKET_UNKNOWN)", () => {
    const { store } = makeStore();
    const { ticket } = store.issue(INPUT);
    store.clear();
    expect(redeem(store, ticket)).toMatchObject({ ok: false, code: "TICKET_UNKNOWN" });
    expect(store.size).toBe(0);
  });
});

describe("SessionOpenTicketStore — pending request board and long-poll", () => {
  it("waitForRequest hands a pending request to exactly one waiter and times out the other ≤ waitMs", async () => {
    const { store } = makeStore();
    const { ticket } = store.issue(INPUT);
    expect(redeem(store, ticket).ok).toBe(true);
    const first = await store.waitForRequest({ waitMs: 200, windowId: "window-aaaa-1" });
    expect(first).toMatchObject({ sessionId: INPUT.sessionId });
    const started = Date.now();
    const second = await store.waitForRequest({ waitMs: 20, windowId: "window-bbbb-2" });
    expect(second).toBeNull();
    expect(Date.now() - started).toBeLessThan(500);
    const snapshot = store.getRequest(first!.requestId)!;
    expect(snapshot.state).toBe("delivered");
    expect(snapshot.deliveredWindowId).toBe("window-aaaa-1");
  });

  it("a long-poll waiter is resolved by a later redeem (same tick) and its window is recorded", async () => {
    const { store, advance } = makeStore();
    const wait = store.waitForRequest({ waitMs: 500, windowId: "window-waiter-1" });
    const { ticket } = store.issue(INPUT);
    expect(redeem(store, ticket).ok).toBe(true);
    const view = await wait;
    expect(view).toEqual({ requestId: expect.any(String), sessionId: INPUT.sessionId, expiresAt: expect.any(Number) });
    const snapshot = store.getRequest(view!.requestId)!;
    expect(snapshot.deliveredWindowId).toBe("window-waiter-1");
    expect(snapshot.state).toBe("delivered");
    advance(1);
  });

  it("reportResult: unknown request 404-ish code, not delivered refused, wrong window refused, every outcome enum accepted", async () => {
    const { store } = makeStore();
    expect(store.reportResult({ requestId: "sor_missing", outcome: "opened" })).toMatchObject({ ok: false, code: "REQUEST_UNKNOWN" });
    const { ticket } = store.issue(INPUT);
    const redeemed = redeem(store, ticket);
    if (!redeemed.ok) throw new Error("unreachable");
    expect(store.reportResult({ requestId: redeemed.requestId, outcome: "opened" })).toMatchObject({ ok: false, code: "REQUEST_NOT_DELIVERED" });
    const view = await store.waitForRequest({ waitMs: 50, windowId: "window-1" });
    expect(view).not.toBeNull();
    expect(store.reportResult({ requestId: view!.requestId, outcome: "opened", windowId: "window-2" })).toMatchObject({ ok: false, code: "WRONG_WINDOW" });
    expect(store.reportResult({ requestId: view!.requestId, outcome: "opened", windowId: "window-1" })).toMatchObject({ ok: true, state: "opened" });
    expect(store.reportResult({ requestId: view!.requestId, outcome: "opened", windowId: "window-1" })).toMatchObject({ ok: true, duplicate: true });
    expect(store.reportResult({ requestId: view!.requestId, outcome: "error", windowId: "window-1" })).toMatchObject({ ok: false, code: "REQUEST_ALREADY_FINAL" });
  });

  it("maps all four renderer outcomes to a terminal failed/opened request", () => {
    for (const outcome of ["missing", "unavailable", "error"] as const) {
      const { store } = makeStore();
      const { ticket } = store.issue(INPUT);
      const redeemed = redeem(store, ticket);
      if (!redeemed.ok) throw new Error("unreachable");
      void store.waitForRequest({ waitMs: 20, windowId: "window-x" });
      // Take synchronously: waitForRequest's first takePending happens before the promise returns.
      expect(store.reportResult({ requestId: redeemed.requestId, outcome, windowId: "window-x" })).toMatchObject({ ok: true, state: "failed" });
      expect(store.getRequest(redeemed.requestId)?.outcome).toBe(outcome);
    }
  });

  it("pending without a renderer fails NO_RENDERER after 30 s; delivered without an answer fails RENDERER_TIMEOUT after 10 s", () => {
    {
      const { store, advance } = makeStore();
      const { ticket } = store.issue(INPUT);
      const redeemed = redeem(store, ticket);
      if (!redeemed.ok) throw new Error("unreachable");
      advance(SESSION_OPEN_NO_RENDERER_TIMEOUT_MS);
      const snapshot = store.getRequest(redeemed.requestId)!;
      expect(snapshot.state).toBe("failed");
      expect(snapshot.failure).toBe("no_renderer");
    }
    {
      const { store, advance } = makeStore();
      const { ticket } = store.issue(INPUT);
      const redeemed = redeem(store, ticket);
      if (!redeemed.ok) throw new Error("unreachable");
      void store.waitForRequest({ waitMs: 50, windowId: "window-y" });
      advance(SESSION_OPEN_RENDERER_TIMEOUT_MS);
      expect(store.getRequest(redeemed.requestId)?.failure).toBe("renderer_timeout");
    }
  });

  it("a request left pending expires after 5 minutes and no longer accepts a result", async () => {
    const { store, advance } = makeStore();
    const { ticket } = store.issue(INPUT);
    const redeemed = redeem(store, ticket);
    if (!redeemed.ok) throw new Error("unreachable");
    advance(300_000);
    expect(store.getRequest(redeemed.requestId)?.state).toBe("expired");
    expect(store.reportResult({ requestId: redeemed.requestId, outcome: "opened" })).toMatchObject({ ok: false, code: "REQUEST_ALREADY_FINAL" });
    await expect(store.waitForRequest({ waitMs: 1 })).resolves.toBeNull();
  });
});
