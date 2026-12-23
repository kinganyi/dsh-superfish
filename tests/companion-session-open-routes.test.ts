/**
 * Phase II P4 — owner-only renderer bridge routes (`companion/session-open/next|result`).
 * Uses the real panel dispatcher with fake HTTP req/res; no DSH runtime, model or database.
 */
import { describe, expect, it } from "vitest";
import { createServer } from "node:http";
import { Readable } from "node:stream";
import {
  createPanelRequestHandler,
  DEFAULT_PANEL_API_PREFIX,
  type PanelRequestHandler,
  type WebServerPeerLike,
} from "../src/host/panel-routes.ts";
import { SessionOpenTicketStore } from "../src/host/session-open-tickets.ts";

const NEXT = "/superfish/api/companion/session-open/next";
const RESULT = "/superfish/api/companion/session-open/result";
const OWNER_PEER: WebServerPeerLike = { id: "owner-peer", principal: { kind: "owner", id: "owner-1" } };
const PET_PEER: WebServerPeerLike = { id: "pet-peer", principal: { kind: "pet", id: "pet-1" } };
const MEMBER_PEER: WebServerPeerLike = { id: "member-peer", principal: { kind: "member", id: "m-1" } };

interface PanelResponse { status: number; headers: Record<string, string>; body: any; text: string; }

async function invokePanel(
  handler: PanelRequestHandler,
  peer: WebServerPeerLike | undefined,
  method: string,
  url: string,
  body?: unknown,
): Promise<PanelResponse> {
  const result = { status: 0, headers: {} as Record<string, string>, body: null as any, text: "" };
  const req = { method, url, headers: {}, ...(body !== undefined ? { body } : {}) } as never;
  const res: any = {
    destroyed: false,
    writeHead(status: number, headers: Record<string, string> = {}) {
      result.status = status;
      result.headers = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
      return this;
    },
    setHeader(key: string, value: unknown) { result.headers[key.toLowerCase()] = String(value); },
    end(payload: unknown) {
      result.text = typeof payload === "string" ? payload : String(payload ?? "");
      try { result.body = JSON.parse(result.text); } catch { result.body = null; }
      return this;
    },
    on() { return this; },
    once() { return this; },
    off() { return this; },
  };
  await handler(req, res, peer);
  return result;
}

function handlerWith(store: SessionOpenTicketStore | undefined, allowLocal = false): PanelRequestHandler {
  return createPanelRequestHandler({
    prefix: DEFAULT_PANEL_API_PREFIX,
    engine: {} as never,
    outbox: {} as never,
    allowUnauthenticatedLocalOwner: allowLocal,
    ...(store ? { sessionOpenTickets: store } : {}),
  } as never);
}

function newStore(): SessionOpenTicketStore {
  return new SessionOpenTicketStore({ serverInstanceId: "route-test-instance" });
}

function seedPending(store: SessionOpenTicketStore, alertId = "turn:s-1:1"): string {
  const lease = store.issue({
    sessionId: "session-open-target-1",
    alertId,
    alertRevision: 1,
    sourceRevision: "rev-1",
    clientId: "desktop-pet",
  });
  const result = store.redeem({ ticket: lease.ticket, clientId: "desktop-pet", nonce: "nonce-11111111" });
  if (!result.ok) throw new Error("seed failed");
  return result.requestId;
}

describe("owner / real-peer gate for the session-open bridge", () => {
  it("rejects no peer, pet and member callers even when allowUnauthenticatedLocalOwner is on, zero state", async () => {
    const store = newStore();
    const requestId = seedPending(store);
    const handler = handlerWith(store, true);
    for (const peer of [undefined, PET_PEER, MEMBER_PEER] as const) {
      for (const [method, url, body] of [
        ["GET", `${NEXT}?waitMs=0`, undefined],
        ["POST", RESULT, { requestId, outcome: "opened" }],
      ] as const) {
        const res = await invokePanel(handler, peer, method, url, body);
        expect(res.status).toBe(403);
        expect(res.body).toMatchObject({ ok: false, data: null, error: { code: "OWNER_REQUIRED" } });
      }
    }
    expect(store.getRequest(requestId)?.state).toBe("pending");
  });

  it("answers 503 SESSION_OPEN_UNAVAILABLE for a real owner when no ticket store is wired", async () => {
    const res = await invokePanel(handlerWith(undefined), OWNER_PEER, "GET", `${NEXT}?waitMs=0`);
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe("SESSION_OPEN_UNAVAILABLE");
  });
});

describe("GET next — long-poll contract and strict query", () => {
  it("returns 200 {request:null} within the wait budget when no request is pending", async () => {
    const store = newStore();
    const started = Date.now();
    const res = await invokePanel(handlerWith(store), OWNER_PEER, "GET", `${NEXT}?waitMs=30&windowId=window-aaaa-1`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, error: null, data: { request: null } });
    expect(Date.now() - started).toBeLessThan(1_500);
  });

  it("invalid waitMs or windowId is 400 and never waits", async () => {
    const store = newStore();
    for (const url of [`${NEXT}?waitMs=abc`, `${NEXT}?waitMs=-1`, `${NEXT}?waitMs=1.5`, `${NEXT}?waitMs=1e5`]) {
      const res = await invokePanel(handlerWith(store), OWNER_PEER, "GET", url);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe("INVALID_WAIT_MS");
    }
    const badWindow = await invokePanel(handlerWith(store), OWNER_PEER, "GET", `${NEXT}?waitMs=0&windowId=${encodeURIComponent("bad window!")}`);
    expect(badWindow.status).toBe(400);
    expect(badWindow.body.error.code).toBe("INVALID_WINDOW_ID");
  });

  it("delivers one pending request object (requestId/sessionId/expiresAt) and then has nothing for a second caller", async () => {
    const store = newStore();
    const requestId = seedPending(store);
    const handler = handlerWith(store);
    const res = await invokePanel(handler, OWNER_PEER, "GET", `${NEXT}?waitMs=50&windowId=window-owner-1`);
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.data.request).toEqual({
      requestId, sessionId: "session-open-target-1", expiresAt: expect.any(Number),
    });
    const text = JSON.stringify(res.body);
    expect(text).not.toContain("ticket");
    expect(text).not.toContain("openTicket");
    const second = await invokePanel(handler, OWNER_PEER, "GET", `${NEXT}?waitMs=10&windowId=window-owner-2`);
    expect(second.body.data.request).toBeNull();
    expect(store.getRequest(requestId)?.state).toBe("delivered");
    expect(store.getRequest(requestId)?.deliveredWindowId).toBe("window-owner-1");
  });

  it("a huge waitMs is clamped to 25 s (contract max) rather than trusting the caller", async () => {
    const store = newStore();
    const started = Date.now();
    // monkeypatch waitForRequest to observe the awaited number and return immediately.
    const calls: number[] = [];
    const original = store.waitForRequest.bind(store);
    (store as unknown as { waitForRequest: typeof store.waitForRequest }).waitForRequest = (options) => {
      calls.push(options.waitMs);
      return original({ ...options, waitMs: 0 });
    };
    const res = await invokePanel(handlerWith(store), OWNER_PEER, "GET", `${NEXT}?waitMs=999999999`);
    expect(res.status).toBe(200);
    expect(calls[0]).toBe(25_000);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("long-polls on a real Node HTTP server: a later redeem wakes the waiting request", async () => {
    const store = newStore();
    const handler = handlerWith(store);
    const server = createServer((req, res) => { void handler(req, res, OWNER_PEER); });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    try {
      const port = (server.address() as { port: number }).port;
      const pending = fetch(`http://127.0.0.1:${port}${NEXT}?waitMs=1000&windowId=window-real-1`);
      await new Promise((resolve) => setTimeout(resolve, 30));
      const lease = store.issue({ sessionId: "session-real-1", alertId: "a", alertRevision: 1, sourceRevision: "r", clientId: "desktop-pet" });
      expect(store.redeem({ ticket: lease.ticket, clientId: "desktop-pet", nonce: "nonce-aaaaaaaa" }).ok).toBe(true);
      const response = await pending;
      expect(response.status).toBe(200);
      const body = await response.json() as any;
      expect(body.data.request.sessionId).toBe("session-real-1");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("POST result — strict body, enum and deliver-window binding", () => {
  it("rejects bad outcome enums and unknown fields strictly, never reports anything", async () => {
    const store = newStore();
    const requestId = seedPending(store);
    await invokePanel(handlerWith(store), OWNER_PEER, "GET", `${NEXT}?waitMs=0&windowId=window-aaaa-1`);
    const handler = handlerWith(store);
    const bad = [
      [{ requestId, outcome: "ok" }, "INVALID_OUTCOME"],
      [{ requestId, outcome: "opened", extra: 1 }, "INVALID_REQUEST"],
      [{ requestId, outcome: "opened", detail: "stack trace" }, "INVALID_REQUEST"],
      [{ requestId: 42, outcome: "opened" }, "INVALID_REQUEST"],
      [{ requestId, outcome: ["opened"] }, "INVALID_OUTCOME"],
      [{ outcome: "opened" }, "INVALID_REQUEST"],
    ] as const;
    for (const [body, code] of bad) {
      const res = await invokePanel(handler, OWNER_PEER, "POST", RESULT, body);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe(code);
    }
    expect(store.getRequest(requestId)?.state).toBe("delivered");
  });

  it("rejects an unknown requestId and a request that was not delivered with 404 / 409, no exception text", async () => {
    const store = newStore();
    const handler = handlerWith(store);
    const unknown = await invokePanel(handler, OWNER_PEER, "POST", RESULT, { requestId: "sor_aaaaaaaaaaaaaaaaaaaa", outcome: "opened" });
    expect(unknown.status).toBe(404);
    expect(unknown.body.error.code).toBe("REQUEST_UNKNOWN");
    const requestId = seedPending(store);
    const notDelivered = await invokePanel(handler, OWNER_PEER, "POST", RESULT, { requestId, outcome: "opened" });
    expect(notDelivered.status).toBe(409);
    expect(notDelivered.body.error.code).toBe("REQUEST_NOT_DELIVERED");
  });

  it("a different window cannot report the delivered request (403 WRONG_WINDOW) and the true window can", async () => {
    const store = newStore();
    const requestId = seedPending(store);
    const handler = handlerWith(store);
    await invokePanel(handler, OWNER_PEER, "GET", `${NEXT}?waitMs=0&windowId=window-aaaa-1`);
    const wrong = await invokePanel(handler, OWNER_PEER, "POST", RESULT, { requestId, outcome: "opened", windowId: "window-bbbb-2" });
    expect(wrong.status).toBe(403);
    expect(wrong.body.error.code).toBe("WRONG_WINDOW");
    const ok = await invokePanel(handler, OWNER_PEER, "POST", RESULT, { requestId, outcome: "opened", windowId: "window-aaaa-1" });
    expect(ok.status).toBe(200);
    expect(ok.body.data).toMatchObject({ requestId, state: "opened" });
    const again = await invokePanel(handler, OWNER_PEER, "POST", RESULT, { requestId, outcome: "opened", windowId: "window-aaaa-1" });
    expect(again.status).toBe(200);
    expect(again.body.data.duplicate).toBe(true);
    const conflict = await invokePanel(handler, OWNER_PEER, "POST", RESULT, { requestId, outcome: "error", windowId: "window-aaaa-1" });
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe("REQUEST_ALREADY_FINAL");
  });

  it("a body over 2 KiB is 413 BODY_TOO_LARGE; missing JSON is 400", async () => {
    const store = newStore();
    const handler = handlerWith(store);
    const raw = JSON.stringify({ requestId: "sor_aaaaaaaaaaaaaaaaaaaa", outcome: "opened", pad: "x".repeat(3000) });
    const req = Object.assign(Readable.from([Buffer.from(raw)]), { method: "POST", url: RESULT, headers: {} }) as never;
    let status = 0;
    let body: any = null;
    const res: any = {
      destroyed: false, writableEnded: false,
      writeHead(s: number) { status = s; return this; },
      setHeader() { return this; },
      end(payload: unknown) { try { body = JSON.parse(String(payload)); } catch { body = null; } return this; },
      on() { return this; }, once() { return this; }, off() { return this; },
    };
    await handler(req, res, OWNER_PEER);
    expect(status).toBe(413);
    expect(body.error.code).toBe("BODY_TOO_LARGE");
    const malformed = await invokePanel(handler, OWNER_PEER, "POST", RESULT, "not an object");
    expect(malformed.status).toBe(400);
  });
});
