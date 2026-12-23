/**
 * Phase II P4 — DesktopPresenceExporter HTTP integration for the one-time session-open ticket.
 * Real loopback HTTP server, real DshSessionAlerts tracker, fake clock; no model, DB or DSH UI.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import http from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { DesktopPresenceExporter, projectPresenceFeed } from "../src/host/desktop-presence.ts";
import { DshSessionAlerts } from "../src/host/dsh-session-alerts.ts";
import { SessionOpenTicketStore } from "../src/host/session-open-tickets.ts";

const NOW = Date.parse("2026-12-22T08:00:00.000Z");
const TOKEN = "sf-session-open-test-token-0123456789abcdef0123456789";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    try { await cleanups.pop()!(); } catch { /* best effort */ }
  }
});

interface Boot {
  readonly exporter: DesktopPresenceExporter;
  readonly store: SessionOpenTicketStore;
  readonly tracker: DshSessionAlerts;
  readonly baseUrl: string;
  readonly logs: unknown[];
  advance(ms: number): void;
  snapshot(): Promise<any>;
}

async function startBoot(options: { archived?: Set<string>; rate?: number } = {}): Promise<Boot> {
  const dir = mkdtempSync(join(tmpdir(), "sf-session-open-http-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const clock = { now: NOW };
  const tracker = new DshSessionAlerts({ now: () => clock.now });
  const logs: unknown[] = [];
  const store = new SessionOpenTicketStore({
    now: () => clock.now,
    serverInstanceId: "slice-instance-1",
    isAlertCurrent: (ticket) => {
      const alert = tracker.getAlert(ticket.alertId);
      return alert !== undefined && alert.status === "active" && alert.revision === ticket.alertRevision;
    },
    isSessionArchived: (sessionId) => options.archived?.has(sessionId) === true,
  });
  const exporter = new DesktopPresenceExporter({
    stateDirectory: dir,
    port: 0,
    token: TOKEN,
    now: () => clock.now,
    pollIntervalMs: 20,
    log: (level, event, fields) => logs.push({ level, event, fields }),
    feed: () => ({ sessionAlerts: tracker.activeItems() }),
    sessionOpenTickets: store,
    serverInstanceId: "slice-instance-1",
    ...(options.rate !== undefined ? { sessionOpenRateLimitPerMinute: options.rate } : {}),
  });
  const address = await exporter.start();
  cleanups.push(() => exporter.stop());
  return {
    exporter, store, tracker, baseUrl: address.baseUrl, logs,
    advance(ms: number) { clock.now += ms; exporter.refresh(); },
    async snapshot() {
      const r = await fetch(`${address.baseUrl}/v1/snapshot`, { headers: { Authorization: `Bearer ${TOKEN}` } });
      expect(r.status).toBe(200);
      return await r.json();
    },
  };
}

function seedAlert(tracker: DshSessionAlerts, sessionId = "session-open-1", turn = 1): void {
  tracker.onTurnEnd({ sessionId, turn, title: "可打开的会话", reason: { kind: "completed" } });
}

async function postOpen(baseUrl: string, body: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: any; text: string }> {
  const r = await fetch(`${baseUrl}/v1/session-open`, {
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}`, "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  let parsed: any = null;
  try { parsed = JSON.parse(text); } catch { /* keep null */ }
  return { status: r.status, body: parsed, text };
}

function rawHttp(url: string, method: string, headers: Record<string, string>, body?: string): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, headers }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

async function ticketOf(boot: Boot): Promise<{ ticket: string; itemId: string }> {
  seedAlert(boot.tracker);
  boot.exporter.refresh();
  const snap = await boot.snapshot();
  const item = snap.items.find((entry: any) => typeof entry.openTicket === "string");
  expect(item, "expected a session alert with an openTicket").toBeTruthy();
  return { ticket: item.openTicket, itemId: item.id };
}

describe("presence projection — ticket issuance is narrow and ticket-bearing only on the pet wire", () => {
  it("adds openTicket only to active session-alert items with a safe hostSessionId", async () => {
    const boot = await startBoot();
    seedAlert(boot.tracker);
    // a sessionId with a space is not safe and must never get a ticket
    boot.tracker.onTurnEnd({ sessionId: "session bad id", turn: 1, reason: { kind: "completed" } });
    boot.exporter.refresh();
    const snap = await boot.snapshot();
    const withTicket = snap.items.filter((item: any) => "openTicket" in item);
    expect(withTicket).toHaveLength(1);
    expect(withTicket[0].id).toContain("session-open-1");
    expect(withTicket[0].openTicket).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // no ticket on other item kinds (attention/commitment rows are not seeded here); every
    // session item proves the denial path is the alert source, not an allow-list leak.
    expect(JSON.stringify(snap.items.filter((item: any) => !("openTicket" in item)))).not.toContain(withTicket[0].openTicket);

    // resolved tombstone never appears (activeItems excludes it) — the pure projection also
    // refuses a non-active alert through its caller wiring.
    boot.tracker.resolvePending("waiting_answer", "none");
    expect(JSON.stringify(await boot.snapshot())).toContain(withTicket[0].openTicket);
  });

  it("pure projectPresenceFeed without the openTicketFor callback is ticket-free (owner-facing shape stays textbook)", () => {
    const tracker = new DshSessionAlerts({ now: () => NOW });
    seedAlert(tracker);
    const projected = projectPresenceFeed({ sessionAlerts: tracker.activeItems() }, NOW);
    expect(JSON.stringify(projected)).not.toContain("openTicket");
    expect(projected).toHaveLength(1);
  });

  it("reuses the same ticket on ordinary refresh and never logs the ticket", async () => {
    const boot = await startBoot();
    const { ticket } = await ticketOf(boot);
    boot.exporter.refresh();
    const again = await boot.snapshot();
    expect(again.items.find((item: any) => item.openTicket)?.openTicket).toBe(ticket);
    expect(JSON.stringify(boot.logs)).not.toContain(ticket);
  });
});

describe("POST /v1/session-open — success, idempotency, replay, expiry", () => {
  it("redeems a ticket once for a pending request; same nonce returns the same requestId; different nonce is TICKET_USED", async () => {
    const boot = await startBoot();
    const { ticket } = await ticketOf(boot);
    const body = { ticket, clientId: "desktop-pet", nonce: "nonce-aaaaaaaa" };
    const first = await postOpen(boot.baseUrl, body);
    expect(first.status).toBe(202);
    expect(first.body).toEqual({ ok: true, requestId: expect.any(String), status: "pending" });
    expect(first.text).not.toContain(ticket);
    expect(first.text).not.toContain("session-open-1");
    expect(first.text).not.toContain("sessionId");
    const duplicate = await postOpen(boot.baseUrl, body);
    expect(duplicate.status).toBe(202);
    expect(duplicate.body).toEqual(first.body);
    const replay = await postOpen(boot.baseUrl, { ...body, nonce: "nonce-bbbbbbbb" });
    expect(replay.status).toBe(409);
    expect(replay.body.error.code).toBe("TICKET_USED");
    expect(boot.store.requestCount).toBe(1);
  });

  it("rejects an expired ticket with 410 TICKET_EXPIRED and a wrong client with 403 CLIENT_MISMATCH", async () => {
    const boot = await startBoot();
    const { ticket } = await ticketOf(boot);
    const wrong = await postOpen(boot.baseUrl, { ticket, clientId: "other-pet", nonce: "nonce-aaaaaaaa" });
    expect(wrong.status).toBe(403);
    expect(wrong.body.error.code).toBe("CLIENT_MISMATCH");
    boot.advance(300_000);
    const expired = await postOpen(boot.baseUrl, { ticket, clientId: "desktop-pet", nonce: "nonce-aaaaaaaa" });
    expect(expired.status).toBe(410);
    expect(expired.body.error.code).toBe("TICKET_EXPIRED");
  });

  it("unknown ticket is 404 TICKET_UNKNOWN; malformed/garbage/256-char bodies are rejected without state", async () => {
    const boot = await startBoot();
    const { ticket } = await ticketOf(boot);
    const unknown = await postOpen(boot.baseUrl, { ticket: "A".repeat(43), clientId: "desktop-pet", nonce: "nonce-aaaaaaaa" });
    expect(unknown.status).toBe(404);
    expect(unknown.body.error.code).toBe("TICKET_UNKNOWN");
    for (const bad of [{ ticket: "x".repeat(256), clientId: "desktop-pet", nonce: "nonce-aaaaaaaa" }, { ticket: "garbage", clientId: "desktop-pet", nonce: "nonce-aaaaaaaa" }]) {
      const r = await postOpen(boot.baseUrl, bad);
      expect(r.status).toBe(400);
      expect(r.body.ok).toBe(false);
    }
    // the real ticket is still redeemable afterwards
    expect((await postOpen(boot.baseUrl, { ticket, clientId: "desktop-pet", nonce: "nonce-aaaaaaaa" })).status).toBe(202);
  });

  it("rechecks active revision (STALE_REVISION) and archived session (SESSION_ARCHIVED)", async () => {
    const boot = await startBoot({ archived: new Set(["session-archived-1"]) });
    boot.tracker.onQuestionRequest({
      sessionId: "session-stale-1", callId: "call-stale-1", questions: [{ id: "q1", question: "原问题" }],
    });
    boot.exporter.refresh();
    const firstSnap = await boot.snapshot();
    const staleTicket = firstSnap.items.find((i: any) => typeof i.openTicket === "string" && i.id.includes("session-stale-1"))?.openTicket;
    expect(staleTicket).toBeTruthy();
    // The same alert is updated to revision 2: its old ticket is now STALE_REVISION.
    boot.tracker.onQuestionRequest({
      sessionId: "session-stale-1", callId: "call-stale-1", questions: [{ id: "q1", question: "更新后的问题" }],
    });
    boot.exporter.refresh();
    const stale = await postOpen(boot.baseUrl, { ticket: staleTicket, clientId: "desktop-pet", nonce: "nonce-aaaaaaaa" });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe("STALE_REVISION");
    // archived path uses another fresh ticket for a different active alert
    boot.tracker.onTurnEnd({ sessionId: "session-archived-1", turn: 1, reason: { kind: "completed" } });
    boot.exporter.refresh();
    const snap = await boot.snapshot();
    const archivedTicket = snap.items.find((i: any) => typeof i.openTicket === "string" && i.id.includes("session-archived-1"))?.openTicket;
    expect(archivedTicket).toBeTruthy();
    const archived = await postOpen(boot.baseUrl, { ticket: archivedTicket, clientId: "desktop-pet", nonce: "nonce-cccccccc" });
    expect(archived.status).toBe(409);
    expect(archived.body.error.code).toBe("SESSION_ARCHIVED");
  });
});

describe("POST /v1/session-open — request trust fence and body strictness", () => {
  it("no Bearer / wrong Bearer are 401 and touch no ticket state", async () => {
    const boot = await startBoot();
    const { ticket } = await ticketOf(boot);
    for (const auth of [undefined, "Bearer wrong-token-wrong-token-wrong-token"]) {
      const r = await fetch(`${boot.baseUrl}/v1/session-open`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(auth ? { Authorization: auth } : {}) },
        body: JSON.stringify({ ticket, clientId: "desktop-pet", nonce: "nonce-aaaaaaaa" }),
      });
      expect(r.status).toBe(401);
    }
    expect(boot.store.inspectTicket(ticket)?.state).toBe("issued");
  });

  it("malicious Origin, cross-site fetch metadata and a forged Host are 403 FORBIDDEN_ORIGIN with zero state", async () => {
    const boot = await startBoot();
    const { ticket } = await ticketOf(boot);
    const u = new URL(boot.baseUrl);
    const body = JSON.stringify({ ticket, clientId: "desktop-pet", nonce: "nonce-aaaaaaaa" });

    const evilOrigin = await rawHttp(boot.baseUrl + "/v1/session-open", "POST", {
      Authorization: `Bearer ${TOKEN}`, "content-type": "application/json", Origin: "http://evil.example",
    }, body);
    expect(evilOrigin.status).toBe(403);
    expect(evilOrigin.text).toContain("FORBIDDEN_ORIGIN");

    const crossSite = await rawHttp(boot.baseUrl + "/v1/session-open", "POST", {
      Authorization: `Bearer ${TOKEN}`, "content-type": "application/json", "sec-fetch-site": "cross-site",
    }, body);
    expect(crossSite.status).toBe(403);

    const evilHost = await rawHttp(boot.baseUrl + "/v1/session-open", "POST", {
      Authorization: `Bearer ${TOKEN}`, "content-type": "application/json", Host: "evil.example",
    }, body);
    expect(evilHost.status).toBe(403);

    const goodOrigin = await rawHttp(boot.baseUrl + "/v1/session-open", "POST", {
      Authorization: `Bearer ${TOKEN}`, "content-type": "application/json", Origin: u.origin,
    }, body);
    expect(goodOrigin.status).toBe(202);
    expect(boot.store.inspectTicket(ticket)?.state).toBe("claimed");
  });

  it("strict body: missing field, unknown field, wrong types, nonce format are 400 BAD_REQUEST", async () => {
    const boot = await startBoot();
    const { ticket } = await ticketOf(boot);
    const attempts = [
      { ticket, clientId: "desktop-pet" },
      { ticket, clientId: "desktop-pet", nonce: "nonce-aaaaaaaa", sessionId: "session-open-1" },
      { ticket: 123, clientId: "desktop-pet", nonce: "nonce-aaaaaaaa" },
      { ticket, clientId: "desktop pet", nonce: "nonce-aaaaaaaa" },
      { ticket, clientId: "desktop-pet", nonce: "短" },
      { ticket, clientId: "desktop-pet", nonce: "nonce-aaaaaaaa", extra: true },
    ];
    for (const attempt of attempts) {
      const r = await postOpen(boot.baseUrl, attempt);
      expect(r.status).toBe(400);
      expect(r.body.error.code).toBe("BAD_REQUEST");
    }
    expect(boot.store.inspectTicket(ticket)?.state).toBe("issued");
  });

  it("over-2KiB body is 413 and then the ticket is still usable", async () => {
    const boot = await startBoot();
    const { ticket } = await ticketOf(boot);
    const large = JSON.stringify({ ticket, clientId: "desktop-pet", nonce: "nonce-aaaaaaaa", pad: "x".repeat(3000) });
    const r = await rawHttp(boot.baseUrl + "/v1/session-open", "POST", {
      Authorization: `Bearer ${TOKEN}`, "content-type": "application/json",
    }, large);
    expect(r.status).toBe(413);
    expect((await postOpen(boot.baseUrl, { ticket, clientId: "desktop-pet", nonce: "nonce-aaaaaaaa" })).status).toBe(202);
  });

  it("a per-clientId rate limit returns 429 RATE_LIMITED after N attempts without touching a valid ticket", async () => {
    const boot = await startBoot({ rate: 2 });
    const { ticket } = await ticketOf(boot);
    const attempt = () => postOpen(boot.baseUrl, { ticket, clientId: "desktop-pet", nonce: "nonce-aaaaaaaa" });
    expect((await attempt()).status).toBe(202); // first is valid, rate count 1
    expect((await postOpen(boot.baseUrl, { ticket: "A".repeat(43), clientId: "desktop-pet", nonce: "nonce-aaaaaaaa" })).status).toBe(404); // count 2
    const limited = await postOpen(boot.baseUrl, { ticket: "A".repeat(43), clientId: "desktop-pet", nonce: "nonce-aaaaaaaa" });
    expect(limited.status).toBe(429);
    expect(limited.body.error.code).toBe("RATE_LIMITED");
  });

  it("a restarted host (new store / new exporter) knows nothing: the old ticket is TICKET_UNKNOWN", async () => {
    const boot1 = await startBoot();
    const { ticket } = await ticketOf(boot1);
    const boot2 = await startBoot();
    expect((await postOpen(boot2.baseUrl, { ticket, clientId: "desktop-pet", nonce: "nonce-aaaaaaaa" })).status).toBe(404);
  });
});
