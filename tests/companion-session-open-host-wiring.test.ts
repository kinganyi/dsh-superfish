/**
 * Phase II P4 host wiring — boot the real host in an isolated temp dataDir with
 * SUPERFISH_DESKTOP_PRESENCE=1 and follow one ticket from the presence snapshot through
 * POST /v1/session-open and the owner-only next/result routes. No DSH runtime, GUI, model or
 * production data is involved.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { applyForTest, type SuperfishRuntimeHandle } from "../src/host/index.ts";
import type { WebServerPeerLike } from "../src/host/panel-routes.ts";

const OWNER_PEER: WebServerPeerLike = { id: "owner-peer", principal: { kind: "owner", id: "owner-42" } };
const PET_PEER: WebServerPeerLike = { id: "pet-peer", principal: { kind: "pet", id: "pet-1" } };
const NEXT = "/superfish/api/companion/session-open/next";
const RESULT = "/superfish/api/companion/session-open/result";
const ALERTS = "/superfish/api/companion/session-alerts";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    try { await cleanups.pop()!(); } catch { /* best effort */ }
  }
});
type Listener = (...args: unknown[]) => unknown;

function createFakeHostContext() {
  const ctx = {
    on(): () => void { return () => {}; },
    get(): unknown { return undefined; },
    webServer: { register: () => () => {} },
    logger: { info() {}, warn() {}, error() {} },
  };
  return { ctx };
}

async function invokePanel(
  handler: SuperfishRuntimeHandle["panelHandler"],
  peer: WebServerPeerLike | undefined,
  method: string,
  url: string,
  body?: unknown,
): Promise<{ status: number; body: any }> {
  let status = 0;
  let parsed: any = null;
  const req = { method, url, headers: {}, ...(body !== undefined ? { body } : {}) } as never;
  const res: any = {
    destroyed: false,
    writeHead(s: number) { status = s; return this; },
    setHeader() { return this; },
    end(payload: unknown) { try { parsed = JSON.parse(String(payload)); } catch { parsed = null; } return this; },
    on() { return this; }, once() { return this; }, off() { return this; },
  };
  await handler(req, res, peer);
  return { status, body: parsed };
}

async function waitUntil(probe: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!probe()) {
    if (Date.now() > deadline) throw new Error("waitUntil timeout");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function bootHost(tag: string): SuperfishRuntimeHandle {
  const dir = mkdtempSync(join(tmpdir(), `sf-session-open-wiring-${tag}-`));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const handle = applyForTest(createFakeHostContext().ctx as never, {
    dataDir: dir,
    aiWorkerEnabled: false,
    allowUnauthenticatedLocalOwner: false,
    factoryPresetOnBoot: false,
    stationRelayOnBoot: false,
    corpusBackfillOnBoot: false,
  });
  cleanups.push(async () => { try { await handle.disposeAsync(); } catch { /* best effort */ } });
  return handle;
}

describe("host wiring — session-open ticket store is shared by exporter and owner routes", () => {
  it("with SUPERFISH_DESKTOP_PRESENCE=1: snapshot ticket -> /v1/session-open -> owner next -> result opened", async () => {
    const previous = process.env.SUPERFISH_DESKTOP_PRESENCE;
    const previousPort = process.env.SUPERFISH_DESKTOP_PRESENCE_PORT;
    process.env.SUPERFISH_DESKTOP_PRESENCE = "1";
    process.env.SUPERFISH_DESKTOP_PRESENCE_PORT = "0";
    try {
      const handle = bootHost("on");
      expect(handle.desktopPresence).toBeDefined();
      expect(handle.sessionOpenTickets).toBeDefined();
      await waitUntil(() => handle.desktopPresence?.address !== null);
      const address = handle.desktopPresence!.address!;
      const pairing = JSON.parse(readFileSync(handle.desktopPresence!.pairingFile, "utf8")) as { token: string };

      handle.sessionAlerts.onTurnEnd({ sessionId: "session-wire-open-1", turn: 1, title: "宿主接线打开", reason: { kind: "completed" } });
      handle.desktopPresence!.refresh();
      const snapRes = await fetch(`${address.baseUrl}/v1/snapshot`, { headers: { Authorization: `Bearer ${pairing.token}` } });
      const snapshot = await snapRes.json() as any;
      expect(snapshot.serverInstanceId).toBe(handle.sessionOpenTickets!.serverInstanceId);
      const ticket = snapshot.items.find((i: any) => i.id.includes("session-wire-open-1"))?.openTicket;
      expect(ticket).toMatch(/^[A-Za-z0-9_-]{43}$/);

      // The owner-panel DTO must not carry the ticket.
      const alertsRes = await invokePanel(handle.panelHandler, OWNER_PEER, "GET", ALERTS);
      expect(alertsRes.status).toBe(200);
      expect(JSON.stringify(alertsRes.body)).not.toContain(ticket);
      expect(JSON.stringify(alertsRes.body)).not.toContain("openTicket");

      const redeemed = await fetch(`${address.baseUrl}/v1/session-open`, {
        method: "POST",
        headers: { Authorization: `Bearer ${pairing.token}`, "content-type": "application/json" },
        body: JSON.stringify({ ticket, clientId: "desktop-pet", nonce: "nonce-aaaaaaaa" }),
      });
      expect(redeemed.status).toBe(202);
      const requestId = (await redeemed.json() as any).requestId as string;

      const next = await invokePanel(handle.panelHandler, OWNER_PEER, "GET", `${NEXT}?waitMs=100&windowId=window-wire-1`);
      expect(next.status).toBe(200);
      expect(next.body.data.request.requestId).toBe(requestId);
      expect(next.body.data.request.sessionId).toBe("session-wire-open-1");
      expect(JSON.stringify(next.body)).not.toContain(ticket);
      const result = await invokePanel(handle.panelHandler, OWNER_PEER, "POST", RESULT, { requestId, outcome: "opened", windowId: "window-wire-1" });
      expect(result.status).toBe(200);
      expect(result.body.data.state).toBe("opened");
      expect(handle.sessionOpenTickets!.getRequest(requestId)?.state).toBe("opened");

      const denied = await invokePanel(handle.panelHandler, PET_PEER, "GET", `${NEXT}?waitMs=0`);
      expect(denied.status).toBe(403);
    } finally {
      if (previous === undefined) delete process.env.SUPERFISH_DESKTOP_PRESENCE;
      else process.env.SUPERFISH_DESKTOP_PRESENCE = previous;
      if (previousPort === undefined) delete process.env.SUPERFISH_DESKTOP_PRESENCE_PORT;
      else process.env.SUPERFISH_DESKTOP_PRESENCE_PORT = previousPort;
    }
  }, 60_000);

  it("with the switch off the bridge routes answer 503 for an owner and no ticket store exists", async () => {
    const previous = process.env.SUPERFISH_DESKTOP_PRESENCE;
    delete process.env.SUPERFISH_DESKTOP_PRESENCE;
    try {
      const handle = bootHost("off");
      expect(handle.desktopPresence).toBeUndefined();
      expect(handle.sessionOpenTickets).toBeUndefined();
      const res = await invokePanel(handle.panelHandler, OWNER_PEER, "GET", `${NEXT}?waitMs=0`);
      expect(res.status).toBe(503);
      expect(res.body.error.code).toBe("SESSION_OPEN_UNAVAILABLE");
    } finally {
      if (previous === undefined) delete process.env.SUPERFISH_DESKTOP_PRESENCE;
      else process.env.SUPERFISH_DESKTOP_PRESENCE = previous;
    }
  }, 60_000);
});
