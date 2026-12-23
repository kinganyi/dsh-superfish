/**
 * Phase II P4-A1 — DesktopPresenceExporter HTTP integration for POST /v1/session-answer.
 * Real loopback HTTP server, real DshSessionAlerts tracker, fake clock; no model or DB.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import http from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DesktopPresenceExporter } from "../src/host/desktop-presence.ts";
import { DshSessionAlerts } from "../src/host/dsh-session-alerts.ts";
import { SessionOpenTicketStore } from "../src/host/session-open-tickets.ts";
import {
  SessionAnswerTicketStore,
  sessionAnswerQuestionDigest,
} from "../src/host/session-answer-tickets.ts";

const NOW = Date.parse("2026-12-23T08:00:00.000Z");
const TOKEN = "sf-session-answer-test-token-0123456789abcdef0123456789";
const cleanups: Array<() => unknown> = [];
afterEach(async () => { while (cleanups.length) { try { await cleanups.pop()!(); } catch { /* */ } } });

async function boot(options: { rate?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sf-answer-http-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const clock = { now: NOW };
  const tracker = new DshSessionAlerts({ now: () => clock.now });
  const answered: unknown[] = [];
  const store = new SessionAnswerTicketStore({
    now: () => clock.now,
    serverInstanceId: "answer-instance-1",
    isAlertCurrent: (ticket) => {
      const alert = tracker.getAlert(ticket.alertId);
      return alert !== undefined && alert.status === "active" && alert.revision === ticket.alertRevision
        && alert.kind === "waiting_answer" && alert.pendingRef === ticket.pendingRef
        && sessionAnswerQuestionDigest(alert.questions) === ticket.questionDigest;
    },
    answer: (input) => { answered.push(input); return true; },
  });
  const openStore = new SessionOpenTicketStore({
    now: () => clock.now,
    serverInstanceId: "answer-instance-1",
    isAlertCurrent: (ticket) => {
      const alert = tracker.getAlert(ticket.alertId);
      return alert !== undefined && alert.status === "active" && alert.revision === ticket.alertRevision;
    },
  });
  const exporter = new DesktopPresenceExporter({
    stateDirectory: dir, port: 0, token: TOKEN, now: () => clock.now, pollIntervalMs: 20,
    feed: () => ({ sessionAlerts: tracker.activeItems() }),
    sessionAnswerTickets: store, serverInstanceId: "answer-instance-1",
    sessionOpenTickets: openStore,
    ...(options.rate !== undefined ? { sessionAnswerRateLimitPerMinute: options.rate } : {}),
  });
  const address = await exporter.start();
  cleanups.push(() => exporter.stop());
  tracker.onQuestionRequest({
    sessionId: "session-answer-1", callId: "call-answer-1",
    questions: [{ id: "q_1", question: "要发布吗？", options: [{ label: "发布" }, { label: "取消" }], multiSelect: false }],
  });
  exporter.refresh();
  const snap = await (await fetch(`${address.baseUrl}/v1/snapshot`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json() as any;
  const item = snap.items.find((i: any) => i.kind === "question");
  return { exporter, store, tracker, baseUrl: address.baseUrl, clock, answered, ticket: item.answerTicket as string, item };
}

async function post(baseUrl: string, body: unknown, headers: Record<string, string> = {}) {
  const r = await fetch(`${baseUrl}/v1/session-answer`, {
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}`, "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  let parsed: any = null;
  try { parsed = JSON.parse(text); } catch { /* keep null */ }
  return { status: r.status, body: parsed, text };
}
const bodyOf = (ticket: string, extra: Record<string, unknown> = {}) =>
  ({ ticket, clientId: "desktop-pet", nonce: "nonce-aaaaaaaa", choice: 0, ...extra });

describe("POST /v1/session-answer — eligible answer flow", () => {
  it("snapshot carries answerTicket plus the exact question/option snapshot it digests", async () => {
    const b = await boot();
    expect(b.ticket).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(b.item.answerQuestion).toBe("要发布吗？");
    expect(b.item.answerOptions).toEqual(["发布", "取消"]);
  });

  it("202 returns one requestId and dispatches the chosen index's snapshot label exactly once", async () => {
    const b = await boot();
    const r = await post(b.baseUrl, bodyOf(b.ticket, { choice: 1 }));
    expect(r.status).toBe(202);
    expect(r.body).toMatchObject({ ok: true, duplicate: false });
    expect(typeof r.body.requestId).toBe("string");
    expect(b.answered).toHaveLength(1);
    expect(b.answered[0]).toMatchObject({ choice: 1, label: "取消", questionId: "q_1", pendingRef: "call-answer-1" });
    expect(r.text).not.toContain(b.ticket);
  });

  it("same nonce retry returns the SAME requestId and does not dispatch the answer twice", async () => {
    const b = await boot();
    const first = await post(b.baseUrl, bodyOf(b.ticket));
    const second = await post(b.baseUrl, bodyOf(b.ticket));
    expect(second.status).toBe(202);
    expect(second.body.requestId).toBe(first.body.requestId);
    expect(second.body.duplicate).toBe(true);
    expect(b.answered).toHaveLength(1);
  });

  it("different nonce with the same ticket → 409 TICKET_USED and zero extra answer", async () => {
    const b = await boot();
    expect((await post(b.baseUrl, bodyOf(b.ticket))).status).toBe(202);
    const used = await post(b.baseUrl, bodyOf(b.ticket, { nonce: "nonce-bbbbbbbb" }));
    expect(used.status).toBe(409);
    expect(used.body.error.code).toBe("TICKET_USED");
    expect(b.answered).toHaveLength(1);
  });
});

describe("POST /v1/session-answer — negative matrix (0 answers)", () => {
  it("unknown/forged ticket → 404 TICKET_UNKNOWN; an openTicket value is not an answer ticket", async () => {
    const b = await boot();
    const bad = await post(b.baseUrl, bodyOf("x".repeat(43)));
    expect(bad.status).toBe(404);
    expect(bad.body.error.code).toBe("TICKET_UNKNOWN");
    expect(b.answered).toHaveLength(0);
  });

  it("expired at the 120 s boundary → 410 TICKET_EXPIRED, 0 answers", async () => {
    const b = await boot();
    b.clock.now += 120_000;
    const r = await post(b.baseUrl, bodyOf(b.ticket));
    expect(r.status).toBe(410);
    expect(r.body.error.code).toBe("TICKET_EXPIRED");
    expect(b.answered).toHaveLength(0);
  });

  it("wrong clientId → 403 CLIENT_MISMATCH, 0 answers", async () => {
    const b = await boot();
    const r = await post(b.baseUrl, bodyOf(b.ticket, { clientId: "another-client" }));
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe("CLIENT_MISMATCH");
    expect(b.answered).toHaveLength(0);
  });

  it("invalid choice index → 400 BAD_REQUEST; choice 200 is not a free-text path; 0 answers", async () => {
    const b = await boot();
    for (const choice of [-1, 2, 1.5]) {
      const r = await post(b.baseUrl, bodyOf(b.ticket, { choice }));
      expect(r.status).toBe(400);
    }
    expect(b.answered).toHaveLength(0);
  });

  it("strict body: extra keys, missing choice or non-numeric choice → 400 BAD_REQUEST before any state change", async () => {
    const b = await boot();
    expect((await post(b.baseUrl, bodyOf(b.ticket, { text: "自定义" }))).status).toBe(400);
    expect((await post(b.baseUrl, { ticket: b.ticket, clientId: "desktop-pet", nonce: "nonce-aaaaaaaa" })).status).toBe(400);
    expect((await post(b.baseUrl, bodyOf(b.ticket, { choice: "0" }))).status).toBe(400);
    expect(b.answered).toHaveLength(0);
  });

  it("stale revision (alert updated) → 409 STALE_REVISION and 0 answers", async () => {
    const b = await boot();
    b.tracker.onQuestionRequest({
      sessionId: "session-answer-1", callId: "call-answer-1",
      questions: [{ id: "q_1", question: "要发布吗？", options: [{ label: "发布" }, { label: "取消" }], multiSelect: false }],
    });
    // Same content does not bump; a changed question does.
    b.tracker.onQuestionRequest({
      sessionId: "session-answer-1", callId: "call-answer-1",
      questions: [{ id: "q_1", question: "改过的题？", options: [{ label: "是" }, { label: "否" }], multiSelect: false }],
    });
    const r = await post(b.baseUrl, bodyOf(b.ticket));
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe("STALE_REVISION");
    expect(b.answered).toHaveLength(0);
  });

  it("Host/Origin fence: cross-site or foreign Host is 403 FORBIDDEN_ORIGIN before auth/body/state", async () => {
    const b = await boot();
    const u = new URL(b.baseUrl);
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request({
        hostname: u.hostname, port: u.port, path: "/v1/session-answer", method: "POST",
        headers: { Host: `evil.example:${u.port}`, Authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
      req.on("error", reject);
      req.end(JSON.stringify(bodyOf(b.ticket)));
    });
    expect(status).toBe(403);
    expect(b.answered).toHaveLength(0);
    const r = await post(b.baseUrl, bodyOf(b.ticket), { Origin: "http://evil.example" });
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe("FORBIDDEN_ORIGIN");
  });

  it("per-clientId rate limit → 429 RATE_LIMITED and still 0 answers after the quota is spent", async () => {
    const b = await boot({ rate: 1 });
    expect((await post(b.baseUrl, bodyOf("x".repeat(43)))).status).toBe(404);
    const r = await post(b.baseUrl, bodyOf(b.ticket));
    expect(r.status).toBe(429);
    expect(r.body.error.code).toBe("RATE_LIMITED");
    expect(b.answered).toHaveLength(0);
  });

  it("an openTicket cannot be redeemed at /v1/session-answer and an answerTicket cannot at /v1/session-open", async () => {
    const b = await boot();
    const snap = await (await fetch(`${b.baseUrl}/v1/snapshot`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json() as any;
    const item = snap.items.find((i: any) => i.kind === "question");
    expect(typeof item.openTicket).toBe("string");
    const wrong = await post(b.baseUrl, bodyOf(item.openTicket));
    expect(wrong.status).toBe(404);
    const r = await fetch(`${b.baseUrl}/v1/session-open`, {
      method: "POST", headers: { Authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ ticket: b.ticket, clientId: "desktop-pet", nonce: "nonce-aaaaaaaa" }),
    });
    expect(r.status).toBe(404);
  });
});
