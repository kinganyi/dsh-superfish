/**
 * Phase II P4-A1 — SessionAnswerTicketStore unit tests (pure memory, injected clock).
 */
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  isSessionAnswerEligible,
  sessionAnswerIssueInputForAlert,
  sessionAnswerQuestionDigest,
  SessionAnswerTicketStore,
  SESSION_ANSWER_TICKET_TTL_MS,
  type SessionAnswerDispatchInput,
} from "../src/host/session-answer-tickets.ts";
import type { SessionAlert, WaitingAnswerSessionAlert } from "../src/host/dsh-session-alerts.ts";

function alert(overrides: Partial<WaitingAnswerSessionAlert> = {}): WaitingAnswerSessionAlert {
  return {
    id: "pending:session-1:waiting_answer:call-1",
    key: "session-1:waiting_answer:call-1",
    kind: "waiting_answer",
    status: "active",
    priority: 30,
    revision: 1,
    sessionId: "session-1",
    createdAt: 1,
    updatedAt: 1,
    pendingRef: "call-1",
    questions: [{ id: "q_1", question: "要发布吗？", options: ["发布", "取消"], multiSelect: false }],
    questionCount: 1,
    truncated: false,
    ...overrides,
  } as WaitingAnswerSessionAlert;
}

const INPUT = () => sessionAnswerIssueInputForAlert(alert(), "source-rev-1", "desktop-pet")!;
const NONCE = "nonce-aaaaaaaa";
const NONCE2 = "nonce-bbbbbbbb";

function makeStore(extra: Record<string, unknown> = {}) {
  let now = 1_000_000;
  const store = new SessionAnswerTicketStore({ now: () => now, serverInstanceId: "instance-A", ...extra });
  return { store, advance(ms: number) { now += ms; }, now: () => now };
}

describe("SessionAnswerTicketStore — eligibility and digest", () => {
  it("accepts exactly the single-question single-select 2..12 option shape and rejects every other shape", () => {
    expect(isSessionAnswerEligible(alert())).toBe(true);
    expect(isSessionAnswerEligible(alert({ questionCount: 2, questions: [alert().questions[0]!, alert().questions[0]!] }))).toBe(false);
    expect(isSessionAnswerEligible(alert({ questions: [{ ...alert().questions[0]!, multiSelect: true }] }))).toBe(false);
    expect(isSessionAnswerEligible(alert({ questions: [{ ...alert().questions[0]!, options: [] }] }))).toBe(false);
    expect(isSessionAnswerEligible(alert({ questions: [{ ...alert().questions[0]!, options: ["only"] }] }))).toBe(false);
    expect(isSessionAnswerEligible(alert({ questions: [{ ...alert().questions[0]!, options: Array.from({ length: 13 }, (_, i) => `o${i}`) }] }))).toBe(false);
    expect(isSessionAnswerEligible(alert({ truncated: true }))).toBe(false);
    expect(isSessionAnswerEligible(alert({ pendingRef: undefined }))).toBe(false);
    expect(isSessionAnswerEligible(alert({ sessionId: "bad/session" }))).toBe(false);
    expect(isSessionAnswerEligible(alert({ questions: [{ ...alert().questions[0]!, id: undefined }] }))).toBe(false);
    expect(isSessionAnswerEligible({ ...alert(), status: "resolved" } as SessionAlert)).toBe(false);
    expect(isSessionAnswerEligible({ ...alert(), kind: "waiting_approval" } as unknown as SessionAlert)).toBe(false);
  });

  it("digest covers the full ordered question snapshot and changes when any field changes", () => {
    const q = alert().questions;
    expect(sessionAnswerQuestionDigest(q)).toMatch(/^[0-9a-f]{64}$/);
    expect(sessionAnswerQuestionDigest(q)).toBe(sessionAnswerQuestionDigest([...q]));
    expect(sessionAnswerQuestionDigest(q)).not.toBe(sessionAnswerQuestionDigest([{ ...q[0]!, options: ["取消", "发布"] }]));
    expect(sessionAnswerQuestionDigest(q)).not.toBe(sessionAnswerQuestionDigest([{ ...q[0]!, question: "改了" }]));
    expect(sessionAnswerQuestionDigest(q)).not.toBe(sessionAnswerQuestionDigest([{ ...q[0]!, header: "新标题" }]));
    expect(sessionAnswerQuestionDigest(q)).not.toBe(sessionAnswerQuestionDigest([{ ...q[0]!, multiSelect: true }]));
  });

  it("issue input binds pendingRef/questionDigest/sourceRevision and rejects ineligible alerts", () => {
    const input = INPUT();
    expect(input).toMatchObject({
      sessionId: "session-1", alertId: alert().id, alertRevision: 1, sourceRevision: "source-rev-1",
      clientId: "desktop-pet", pendingRef: "call-1", questionId: "q_1", optionLabels: ["发布", "取消"],
    });
    expect(sessionAnswerIssueInputForAlert(alert({ truncated: true }), "source-rev-1", "desktop-pet")).toBeUndefined();
  });
});

describe("SessionAnswerTicketStore — ticket lifecycle", () => {
  it("issues a 256-bit base64url ticket and stores only its SHA-256 hash (no plaintext in the record)", () => {
    const { store } = makeStore();
    const lease = store.issue(INPUT());
    expect(lease.ticket).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(lease.ticket, "base64url")).toHaveLength(32);
    const hash = createHash("sha256").update(lease.ticket, "utf8").digest("hex");
    const internal = store as unknown as { tickets: Map<string, unknown> };
    expect(internal.tickets.has(hash)).toBe(true);
    expect(internal.tickets.has(lease.ticket)).toBe(false);
    expect(JSON.stringify([...internal.tickets.values()])).not.toContain(lease.ticket);
    expect(store.inspectTicket(lease.ticket)).toMatchObject({ state: "issued", ticketId: lease.ticketId });
    expect(JSON.stringify(store.inspectTicket(lease.ticket))).not.toContain(lease.ticket);
  });

  it("TTL is at most 120 s: live at 119999 ms, expired at exactly 120000 ms", () => {
    const { store, advance } = makeStore();
    const { ticket } = store.issue(INPUT());
    expect(SESSION_ANSWER_TICKET_TTL_MS).toBe(120_000);
    advance(119_999);
    expect(store.inspectTicket(ticket)?.state).toBe("issued");
    advance(1);
    expect(store.redeem({ ticket, clientId: "desktop-pet", nonce: NONCE, choice: 0 })).toMatchObject({ ok: false, code: "TICKET_EXPIRED" });
    expect(store.inspectTicket(ticket)?.state).toBe("expired");
  });

  it("clamps a caller-supplied ttlMs to the 120 s ceiling", () => {
    const { store } = makeStore({ ttlMs: 999_999 });
    const lease = store.issue(INPUT());
    expect(lease.expiresAt - 1_000_000).toBe(120_000);
  });

  it("issueForSlot keeps one ticket per slot and renews near expiry", () => {
    const { store, advance } = makeStore();
    const first = store.issueForSlot("slot-1", INPUT());
    expect(store.issueForSlot("slot-1", INPUT()).ticket).toBe(first.ticket);
    advance(120_000 - 30_000 + 1);
    const renewed = store.issueForSlot("slot-1", INPUT());
    expect(renewed.ticket).not.toBe(first.ticket);
  });

  it("rejects unsafe issue inputs instead of minting a ticket", () => {
    const { store } = makeStore();
    expect(() => store.issue({ ...INPUT(), sessionId: "bad/session" })).toThrow(/^session-answer: unsafe sessionId$/);
    expect(() => store.issue({ ...INPUT(), optionLabels: ["only"] })).toThrow(/^session-answer: invalid optionLabels$/);
    expect(() => store.issue({ ...INPUT(), questionDigest: "not-a-digest" })).toThrow(/^session-answer: invalid questionDigest$/);
    expect(store.size).toBe(0);
  });
});

describe("SessionAnswerTicketStore — redemption negatives and exactly-once", () => {
  it("unknown, garbage and wrong-server-instance tickets are TICKET_UNKNOWN and change no state", () => {
    const { store } = makeStore();
    const other = makeStore({ serverInstanceId: "instance-B" });
    const { ticket } = store.issue(INPUT());
    for (const bad of ["", "x".repeat(64), "not-a-ticket"]) {
      expect(store.redeem({ ticket: bad, clientId: "desktop-pet", nonce: NONCE, choice: 0 })).toMatchObject({ ok: false, code: "TICKET_UNKNOWN" });
    }
    expect(other.store.redeem({ ticket, clientId: "desktop-pet", nonce: NONCE, choice: 0 })).toMatchObject({ ok: false, code: "TICKET_UNKNOWN" });
    expect(store.size).toBe(1);
  });

  it("wrong clientId is CLIENT_MISMATCH and leaves the ticket unused", () => {
    const { store } = makeStore();
    const answer = vi.fn(() => true);
    const s = new SessionAnswerTicketStore({ now: () => 1_000_000, serverInstanceId: "instance-A", answer });
    const { ticket } = s.issue(INPUT());
    expect(s.redeem({ ticket, clientId: "someone-else", nonce: NONCE, choice: 0 })).toMatchObject({ ok: false, code: "CLIENT_MISMATCH" });
    expect(answer).not.toHaveBeenCalled();
    expect(s.inspectTicket(ticket)?.state).toBe("issued");
  });

  it("out-of-range / non-integer choice is CHOICE_INVALID and the ticket stays usable", () => {
    const { store } = makeStore();
    const answer = vi.fn(() => true);
    const s = new SessionAnswerTicketStore({ now: () => 1_000_000, serverInstanceId: "instance-A", answer });
    const { ticket } = s.issue(INPUT());
    for (const bad of [-1, 2, 1.5, 99]) {
      expect(s.redeem({ ticket, clientId: "desktop-pet", nonce: NONCE, choice: bad })).toMatchObject({ ok: false, code: "CHOICE_INVALID" });
    }
    expect(answer).not.toHaveBeenCalled();
    expect(s.redeem({ ticket, clientId: "desktop-pet", nonce: NONCE, choice: 1 }).ok).toBe(true);
    expect(answer).toHaveBeenCalledWith(expect.objectContaining({ label: "取消", choice: 1 }));
  });

  it("success dispatches the chosen index as the ticket snapshot label and returns one requestId", () => {
    const { store } = makeStore();
    const answer = vi.fn((_input: SessionAnswerDispatchInput) => true);
    const s = new SessionAnswerTicketStore({ now: () => 1_000_000, serverInstanceId: "instance-A", answer });
    const { ticket } = s.issue(INPUT());
    const result = s.redeem({ ticket, clientId: "desktop-pet", nonce: NONCE, choice: 1 });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.requestId).toMatch(/^sar_[A-Za-z0-9_-]{20,}$/);
      expect(result.duplicate).toBe(false);
      expect(s.getRequest(result.requestId)).toMatchObject({ questionId: "q_1", label: "取消", choice: 1 });
    }
    expect(answer).toHaveBeenCalledTimes(1);
    expect(answer.mock.calls[0]![0]).toMatchObject({ pendingRef: "call-1", questionId: "q_1", label: "取消", choice: 1 });
    expect(s.inspectTicket(ticket)?.state).toBe("claimed");
  });

  it("same nonce retry returns the SAME requestId (duplicate) and never calls answer again", () => {
    const answer = vi.fn(() => true);
    const s = new SessionAnswerTicketStore({ now: () => 1_000_000, serverInstanceId: "instance-A", answer });
    const { ticket } = s.issue(INPUT());
    const first = s.redeem({ ticket, clientId: "desktop-pet", nonce: NONCE, choice: 0 });
    const second = s.redeem({ ticket, clientId: "desktop-pet", nonce: NONCE, choice: 0 });
    expect(first.ok && second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(second.requestId).toBe(first.requestId);
      expect(second.duplicate).toBe(true);
    }
    expect(answer).toHaveBeenCalledTimes(1);
    expect(s.requestCount).toBe(1);
  });

  it("a different nonce (or the same nonce with a different choice) is TICKET_USED", () => {
    const s = new SessionAnswerTicketStore({ now: () => 1_000_000, serverInstanceId: "instance-A", answer: () => true });
    const { ticket } = s.issue(INPUT());
    expect(s.redeem({ ticket, clientId: "desktop-pet", nonce: NONCE, choice: 0 }).ok).toBe(true);
    expect(s.redeem({ ticket, clientId: "desktop-pet", nonce: NONCE2, choice: 0 })).toMatchObject({ ok: false, code: "TICKET_USED" });
    expect(s.redeem({ ticket, clientId: "desktop-pet", nonce: NONCE, choice: 1 })).toMatchObject({ ok: false, code: "TICKET_USED" });
  });

  it("isAlertCurrent false (stale revision or resolved) is STALE_REVISION and answers nobody", () => {
    const answer = vi.fn(() => true);
    let current = true;
    const s = new SessionAnswerTicketStore({ now: () => 1_000_000, serverInstanceId: "instance-A", answer, isAlertCurrent: () => current });
    const { ticket } = s.issue(INPUT());
    current = false;
    expect(s.redeem({ ticket, clientId: "desktop-pet", nonce: NONCE, choice: 0 })).toMatchObject({ ok: false, code: "STALE_REVISION" });
    expect(answer).not.toHaveBeenCalled();
    expect(s.inspectTicket(ticket)?.state).toBe("issued");
    current = true;
    expect(s.redeem({ ticket, clientId: "desktop-pet", nonce: NONCE, choice: 0 }).ok).toBe(true);
  });

  it("dispatch returning false is ANSWER_UNAVAILABLE and leaves the ticket unconsumed for a later retry", () => {
    let accept = false;
    const answer = vi.fn(() => accept);
    const s = new SessionAnswerTicketStore({ now: () => 1_000_000, serverInstanceId: "instance-A", answer });
    const { ticket } = s.issue(INPUT());
    expect(s.redeem({ ticket, clientId: "desktop-pet", nonce: NONCE, choice: 0 })).toMatchObject({ ok: false, code: "ANSWER_UNAVAILABLE" });
    expect(s.inspectTicket(ticket)?.state).toBe("issued");
    accept = true;
    expect(s.redeem({ ticket, clientId: "desktop-pet", nonce: NONCE, choice: 0 }).ok).toBe(true);
  });

  it("two concurrent redeems of one ticket: exactly one succeeds and exactly one answer dispatch happens", () => {
    const answer = vi.fn(() => true);
    const s = new SessionAnswerTicketStore({ now: () => 1_000_000, serverInstanceId: "instance-A", answer });
    const { ticket } = s.issue(INPUT());
    const a = s.redeem({ ticket, clientId: "desktop-pet", nonce: NONCE, choice: 0 });
    const b = s.redeem({ ticket, clientId: "desktop-pet", nonce: NONCE2, choice: 1 });
    expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1);
    expect(answer).toHaveBeenCalledTimes(1);
    expect(s.requestCount).toBe(1);
  });

  it("host restart (fresh store) forgets the ticket → TICKET_UNKNOWN", () => {
    const { store } = makeStore();
    const { ticket } = store.issue(INPUT());
    const afterRestart = new SessionAnswerTicketStore({ now: () => 1_000_000, serverInstanceId: "instance-A", answer: () => true });
    expect(afterRestart.redeem({ ticket, clientId: "desktop-pet", nonce: NONCE, choice: 0 })).toMatchObject({ ok: false, code: "TICKET_UNKNOWN" });
  });
});
