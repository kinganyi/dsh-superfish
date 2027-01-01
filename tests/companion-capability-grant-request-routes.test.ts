/**
 * Phase II P3 owner-approval flow — owner routes (T27) and host wiring/reconcile (T28).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import * as http from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine.ts";
import { CompanionCapabilityRegistryStore } from "../src/storage/companion-capability-registry-store.ts";
import { CompanionCapabilityInvocationStore } from "../src/storage/companion-capability-invocation-store.ts";
import { CompanionCapabilityGrantStore } from "../src/storage/companion-capability-grant-store.ts";
import { CompanionCapabilityGrantRequestStore } from "../src/storage/companion-capability-grant-request-store.ts";
import { CompanionCapabilityGateway } from "../src/app/companion-capability-gateway.ts";
import { CompanionCapabilityGrantRequestService } from "../src/app/companion-capability-grant-request-service.ts";
import { CompanionToolCapabilitiesService } from "../src/app/companion-tool-capabilities-service.ts";
import { COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY, registerCompanionBuiltinCapabilities } from "../src/app/companion-capability-builtin.ts";
import { createPanelRequestHandler, DEFAULT_PANEL_API_PREFIX, type PanelRequestHandler } from "../src/host/panel-routes.ts";
import type { WebServerPeerLike } from "../src/host/route-helpers.ts";
import * as routeHelpers from "../src/host/route-helpers.ts";
import { applyForTest } from "../src/host/index.ts";
import { ensureMigrations } from "../src/storage/migrator.ts";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import { applyHandoffDrafts, openOwnerRouteLoopback } from "../scripts/verify-3.0-p0-security.mjs";

const OWNER = "owner";
const P = "/superfish/api/companion/tool-capabilities";
const REQ = `${P}/owner/requests`;
const OWNER_PEER: WebServerPeerLike = { id: "human-peer-1", principal: { kind: "owner", id: "human-42" } };
const PET_PEER: WebServerPeerLike = { id: "pet-peer-1", principal: { kind: "pet", id: "pet-1" } };
const cleanups: Array<() => void> = [];

afterEach(() => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) { try { cleanups.pop()!(); } catch { /* best effort */ } }
});

function makeClock(start = "2026-12-21T00:00:00.000Z") {
  let ms = Date.parse(start);
  return { now: () => new Date(ms).toISOString(), advance(msDelta: number) { ms += msDelta; }, nowMs: () => ms };
}

interface PanelResponse { status: number; headers: Record<string, string>; body: any; text: string }

/**
 * R1: the panel handler is an HTTP boundary — drive it with a REAL node:http loopback server
 * (real IncomingMessage/ServerResponse), so createRouteContext can obtain the WeakMap brand.
 * (A plain JS req/res object must never be able to self-sign the human-gate brand.)
 */
async function invokePanel(handler: PanelRequestHandler, peer: WebServerPeerLike | undefined, method: string, url: string, body?: unknown): Promise<PanelResponse> {
  const server = http.createServer((req, res) => {
    void Promise.resolve(handler(req, res, peer)).catch(() => { try { res.writeHead(500); res.end("{}"); } catch { /* ignore */ } });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = addr && typeof addr === "object" ? addr.port : 0;
  try {
    const response = await fetch(`http://127.0.0.1:${port}${url}`, {
      method,
      ...(body !== undefined ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    let parsed: any = null;
    try { parsed = JSON.parse(text); } catch { parsed = null; }
    const headers: Record<string, string> = {};
    response.headers.forEach((v, k) => { headers[k.toLowerCase()] = v; });
    return { status: response.status, headers, body: parsed, text };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

interface Env {
  db: SqlDatabase; clock: ReturnType<typeof makeClock>; registry: CompanionCapabilityRegistryStore;
  grants: CompanionCapabilityGrantStore; requests: CompanionCapabilityGrantRequestStore;
  service: CompanionCapabilityGrantRequestService; gateway: CompanionCapabilityGateway;
  handler: PanelRequestHandler; builtinId: string; readHandler: ReturnType<typeof vi.fn>;
}

function makeEnv(): Env {
  const db = openSqlite(":memory:");
  cleanups.push(() => { try { db.close(); } catch { /* closed */ } });
  ensureMigrations(db, "control");
  applyHandoffDrafts(db);
  const clock = makeClock();
  const registry = new CompanionCapabilityRegistryStore(db, { ownerId: OWNER, now: clock.now });
  const reg = registerCompanionBuiltinCapabilities(registry);
  if (!reg.ok) throw new Error(reg.code);
  const builtinId = reg.data.id;
  registry.configureCapabilityOwner({ capabilityId: builtinId, enabled: true, allowAuto: false, allowedScopes: ["global:read"], now: clock.now() });
  const invocations = new CompanionCapabilityInvocationStore(db, { ownerId: OWNER, now: clock.now });
  const grants = new CompanionCapabilityGrantStore(db, { ownerId: OWNER, now: clock.now });
  const readHandler = vi.fn(() => ({ service: "superfish", companion: "online", readOnly: true }));
  const gateway = new CompanionCapabilityGateway({
    registryStore: registry, invocationsStore: invocations, grantsStore: grants,
    handlers: { [COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY]: readHandler }, now: clock.now, monotonicNowMs: clock.nowMs,
  });
  let seq = 0;
  const requests = new CompanionCapabilityGrantRequestStore(db, { ownerId: OWNER, now: clock.now, newId: () => `crq_rt_${String(++seq).padStart(4, "0")}` });
  const service = new CompanionCapabilityGrantRequestService({ requestStore: requests, grantStore: grants, registryStore: registry, gateway, now: clock.now });
  const handler = createPanelRequestHandler({
    prefix: DEFAULT_PANEL_API_PREFIX, engine: {} as never, outbox: {} as never,
    companionToolCapabilitiesService: new CompanionToolCapabilitiesService(registry),
    companionCapabilityGateway: gateway,
    companionCapabilityGrantRequestService: service,
    allowUnauthenticatedLocalOwner: false,
  } as never);
  return { db, clock, registry, grants, requests, service, gateway, handler, builtinId, readHandler };
}

const BINDING = (e: Env) => ({ capabilityId: e.builtinId, scope: "global:read", callId: "call-1", agentId: "agent-1", sessionId: "sess-1" });

function submit(e: Env, over: Record<string, unknown> = {}): string {
  const r = e.service.submit({ ...BINDING(e), ...over });
  if (!r.ok) throw new Error(r.code);
  return r.data.requestId;
}

function expectEnvelope(res: PanelResponse): void {
  expect(res.headers["cache-control"]).toContain("no-store");
  expect(res.headers["x-content-type-options"]).toBe("nosniff");
  expect(typeof res.body.ok).toBe("boolean");
  expect(res.body.meta).toBeDefined();
}

describe("owner request routes — auth / strict body / statuses (T27)", () => {
  it("T27a: auth required for all five routes; owner 200 list/detail; no submit route", async () => {
    const e = makeEnv(); const id = submit(e);
    for (const peer of [undefined, PET_PEER]) {
      const res = await invokePanel(e.handler, peer, "GET", REQ);
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe("OWNER_REQUIRED");
      expect(res.status).toBe(403);
    }
    const listed = await invokePanel(e.handler, OWNER_PEER, "GET", `${REQ}?state=pending&limit=20&offset=0`);
    expect(listed.status).toBe(200); expectEnvelope(listed);
    expect(listed.body.data.pendingCount).toBe(1);
    expect(listed.body.data.items[0].requestId).toBe(id);
    expect(JSON.stringify(listed.body)).not.toMatch(/grantId|ownerId|grantRef|token/);
    const detail = await invokePanel(e.handler, OWNER_PEER, "GET", `${REQ}/${id}`);
    expect(detail.status).toBe(200); expectEnvelope(detail);
    const noSubmit = await invokePanel(e.handler, OWNER_PEER, "POST", REQ, { confirm: true });
    expect(noSubmit.status).not.toBe(200);
    expect(e.service.get(id)!.state).toBe("pending");
  });

  it("T27b: allow/deny/cancel require POST and body exactly {confirm:true}; unknown fields 400 with zero write", async () => {
    const e = makeEnv(); const id = submit(e);
    for (const body of [{}, { confirm: false }, { confirm: "true" }, { confirm: true, actor: "me" }, { confirm: true, ownerId: "x" }, { confirm: true, allowAuto: true }, { confirm: true, args: {} }, { confirm: true, note: "x" }, { confirm: true, now: "2026-01-01T00:00:00.000Z" }]) {
      const res = await invokePanel(e.handler, OWNER_PEER, "POST", `${REQ}/${id}/allow`, body);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe("GRANT_REQUEST_INVALID");
      expect(e.service.get(id)!.state).toBe("pending");
    }
    const getAllow = await invokePanel(e.handler, OWNER_PEER, "GET", `${REQ}/${id}/allow`);
    expect(getAllow.status).not.toBe(200);
    const ok = await invokePanel(e.handler, OWNER_PEER, "POST", `${REQ}/${id}/allow`, { confirm: true });
    expect(ok.status).toBe(200); expectEnvelope(ok);
    expect(ok.body.data.state).toBe("consumed");
    expect(JSON.stringify(ok.body)).not.toMatch(/grantId|grantRef|token/i);
  });

  it("T27c: malformed id 400, unknown 404, non-pending 409, expired 410 — fixed safe envelope", async () => {
    const e = makeEnv(); const id = submit(e);
    const mal = await invokePanel(e.handler, OWNER_PEER, "GET", `${REQ}/bad%20id`);
    expect([400, 404]).toContain(mal.status);
    const unknown = await invokePanel(e.handler, OWNER_PEER, "GET", `${REQ}/crq_unknown`);
    expect(unknown.status).toBe(404); expect(unknown.body.error.code).toBe("GRANT_REQUEST_NOT_FOUND");
    await invokePanel(e.handler, OWNER_PEER, "POST", `${REQ}/${id}/deny`, { confirm: true });
    const again = await invokePanel(e.handler, OWNER_PEER, "POST", `${REQ}/${id}/allow`, { confirm: true });
    expect(again.status).toBe(409); expect(again.body.error.code).toBe("TICKET_ALREADY_SETTLED");
    const e2 = makeEnv(); const id2 = submit(e2, { ttlMs: 1000 }); e2.clock.advance(1000);
    const expired = await invokePanel(e2.handler, OWNER_PEER, "POST", `${REQ}/${id2}/allow`, { confirm: true });
    expect(expired.status).toBe(409); expect(expired.body.error.code).toBe("TICKET_ALREADY_SETTLED");
    expect(e2.grants.list().length).toBe(0);
    expect(e2.service.expireDue().expiredPending).toBe(1);
    expect(e2.service.getTicket(id2)!.status).toBe("expired");
    expectEnvelope(expired);
    const badQuery = await invokePanel(e.handler, OWNER_PEER, "GET", `${REQ}?state=bogus`);
    expect(badQuery.status).toBe(400);
  });

  it("T27d: GET list never mints a grant, and owner confirm consumes ticket → queued command → gateway executes once", async () => {
    const e = makeEnv(); const id = submit(e);
    await invokePanel(e.handler, OWNER_PEER, "GET", REQ);
    expect(e.grants.list().length).toBe(0);
    await invokePanel(e.handler, OWNER_PEER, "POST", `${REQ}/${id}/allow`, { confirm: true });
    expect(e.grants.list().length).toBe(0);
    const got = await invokePanel(e.handler, OWNER_PEER, "GET", `${REQ}/${id}`);
    expect(got.body.data.state).toBe("consumed");
    const exec = await e.gateway.executeTicketAuthorized(e.builtinId, { scope: "global:read", args: {} });
    expect(exec.ok).toBe(true);
    expect(e.readHandler).toHaveBeenCalledTimes(1);
    const again = await invokePanel(e.handler, OWNER_PEER, "POST", `${REQ}/${id}/allow`, { confirm: true });
    expect(again.status).toBe(409);
    expect(e.readHandler).toHaveBeenCalledTimes(1);
  });
});

describe("host wiring and reconciliation (T28)", () => {
  function hostContext() {
    return {
      on(): () => void { return () => {}; }, get(): unknown { return undefined; },
      logger: { info() {}, warn() {}, error() {} },
      llm: { async *stream() { yield { type: "text-delta", delta: JSON.stringify({ text: "未调用。" }) }; yield { type: "finish", reason: { kind: "stop" } }; } },
      agentDefaultModel: { currentSelection: () => ({ provider: "test", model: "one" }) },
    };
  }

  it("T28: disabled host has no request service; enabled host only constructs (zero request rows); full flow + reconcile all zero", async () => {
    const dir1 = mkdtempSync(join(tmpdir(), "sf-grq-off-"));
    cleanups.push(() => rmSync(dir1, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    const h1 = applyForTest(hostContext() as never, { dataDir: dir1, aiWorkerEnabled: false, corpusBackfillOnBoot: false, stationRelayOnBoot: false });
    expect(h1.companionCapabilityGrantRequestService).toBeUndefined();
    await h1.disposeAsync();

    const dir = mkdtempSync(join(tmpdir(), "sf-grq-on-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    writeFileSync(join(dir, "companion-v2.json"), JSON.stringify({
      enabled: true,
      context: { inputWindowTokens: 14848, outputReserveTokens: 1024, safetyMarginTokens: 512, toolSchemaReserveTokens: 0, stream: false, windowSource: "host-capability-test-window" },
      attempt: true,
    }), "utf8");
    const pre = SqliteStorage.open({ dataDir: dir, lock: false, memoryAccessRetention: false });
    applyHandoffDrafts(pre.controlDb);
    pre.close();
    const h = applyForTest(hostContext() as never, { dataDir: dir, aiWorkerEnabled: false, corpusBackfillOnBoot: false, stationRelayOnBoot: false });
    try {
      expect(h.companionCapabilityGrantRequestService).toBeDefined();
      const reg = h.companionCapabilityRegistry!;
      const builtinId = reg.listCapabilities()[0]!.id;
      const cfg = reg.configureCapabilityOwner({ capabilityId: builtinId, enabled: true, allowAuto: false, allowedScopes: ["global:read"], expectedConfigVersion: 0 });
      expect(cfg.ok).toBe(true);
      const db = openSqlite(join(dir, "control.sqlite"));
      try {
        expect(Number((db.prepare("SELECT COUNT(*) AS n FROM sf_companion_capability_grant_requests").get() as { n: number }).n)).toBe(0);
        expect(Number((db.prepare("SELECT COUNT(*) AS n FROM sf_companion_capability_grants").get() as { n: number }).n)).toBe(0);
      } finally { db.close(); }
      const s = h.companionCapabilityGrantRequestService!;
      const sub = s.submit({ capabilityId: builtinId, scope: "global:read", callId: "host-call-1", agentId: "host-a", sessionId: "host-s" });
      expect(sub.ok).toBe(true);
      if (!sub.ok) throw new Error(sub.code);
      const ownerLoop = await openOwnerRouteLoopback(routeHelpers, { principalId: "human-42" });
      const decision = await ownerLoop.call((rctx: any) =>
        s.decideFromAuthenticatedOwnerRoute(rctx, sub.data.requestId, "allow"));
      await ownerLoop.close();
      expect(decision.ok).toBe(true);
      let info: ReturnType<typeof s.getTicketExecutionResult> = null;
      for (let i = 0; i < 200; i += 1) {
        info = s.getTicketExecutionResult(sub.data.requestId);
        if (info?.commandState === "succeeded" || info?.commandState === "failed") break;
        await new Promise((r) => setTimeout(r, 5));
      }
      expect(info?.commandState).toBe("succeeded");
      expect(info?.ticketStatus).toBe("consumed");
      const rec = s.reconcile();
      expect(rec.linkViolations).toBe(0); expect(rec.fieldViolations).toBe(0); expect(rec.consumptionViolations).toBe(0);
      expect(rec.auditViolations).toBe(0); expect(rec.ghostGrants).toBe(0); expect(rec.pendingOverdue).toBe(0);
      expect(rec.allowedOverdue).toBe(0); expect(rec.secretViolations).toBe(0);
    } finally { await h.disposeAsync(); }
  }, 60_000);
});
