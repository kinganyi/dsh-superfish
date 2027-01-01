/**
 * Phase II P3 owner-approval flow — request service T09–T26 (temp SQLite + fake handler only).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine.ts";
import { CompanionCapabilityRegistryStore } from "../src/storage/companion-capability-registry-store.ts";
import { CompanionCapabilityInvocationStore } from "../src/storage/companion-capability-invocation-store.ts";
import { CompanionCapabilityGrantStore } from "../src/storage/companion-capability-grant-store.ts";
import { CompanionCapabilityGrantRequestStore } from "../src/storage/companion-capability-grant-request-store.ts";
import { CompanionCapabilityGateway, type CompanionCapabilityHandler } from "../src/app/companion-capability-gateway.ts";
import { CompanionCapabilityGrantRequestService } from "../src/app/companion-capability-grant-request-service.ts";
import { registerCompanionBuiltinCapabilities, COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY } from "../src/app/companion-capability-builtin.ts";
import type { DomainResult } from "../src/domain/types.ts";
import { ensureMigrations } from "../src/storage/migrator.ts";
import * as routeHelpers from "../src/host/route-helpers.ts";
import { applyHandoffDrafts, openOwnerRouteLoopback } from "../scripts/verify-3.0-p0-security.mjs";

const OWNER = "owner-approval-test";
const T0 = "2026-12-22T10:00:00.000Z";
const cleanups: Array<() => void> = [];

afterEach(() => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) { try { cleanups.pop()!(); } catch { /* best effort */ } }
});

function makeClock(start = T0) {
  let ms = Date.parse(start);
  return { now: () => new Date(ms).toISOString(), ms: () => ms, advance(d: number) { ms += d; } };
}

interface Env {
  readonly db: SqlDatabase;
  readonly clock: ReturnType<typeof makeClock>;
  readonly registry: CompanionCapabilityRegistryStore;
  readonly invocations: CompanionCapabilityInvocationStore;
  readonly grants: CompanionCapabilityGrantStore;
  readonly requestStore: CompanionCapabilityGrantRequestStore;
  readonly service: CompanionCapabilityGrantRequestService;
  readonly gateway: CompanionCapabilityGateway;
  readonly handler: ReturnType<typeof vi.fn>;
  readonly builtinId: string;
}

function makeEnv(opts: { handler?: CompanionCapabilityHandler; configure?: boolean } = {}): Env {
  const db = openSqlite(":memory:");
  cleanups.push(() => { try { db.close(); } catch { /* closed */ } });
  ensureMigrations(db, "control");
  applyHandoffDrafts(db);
  const clock = makeClock();
  const registry = new CompanionCapabilityRegistryStore(db, { ownerId: OWNER, now: clock.now });
  if (!registerCompanionBuiltinCapabilities(registry).ok) throw new Error("builtin registration failed");
  const builtinId = registry.listCapabilities().find((m) => m.stableKey === COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY)!.id;
  if (opts.configure !== false) {
    const c = registry.configureCapabilityOwner({
      capabilityId: builtinId, enabled: true, allowAuto: false, allowedScopes: ["global:read"], now: clock.now(),
    });
    if (!c.ok) throw new Error(`configure failed: ${c.code}`);
  }
  const invocations = new CompanionCapabilityInvocationStore(db, { ownerId: OWNER, now: clock.now });
  const grants = new CompanionCapabilityGrantStore(db, { ownerId: OWNER, now: clock.now });
  const handler = vi.fn(opts.handler ?? (() => ({ service: "superfish", companion: "online", readOnly: true })));
  const gateway = new CompanionCapabilityGateway({
    registryStore: registry, invocationsStore: invocations, grantsStore: grants,
    handlers: { [COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY]: handler },
    now: clock.now, monotonicNowMs: () => 0,
  });
  let seq = 0;
  const requestStore = new CompanionCapabilityGrantRequestStore(db, {
    ownerId: OWNER, now: clock.now, newId: () => `crq_svc_${String(++seq).padStart(4, "0")}`,
  });
  const service = new CompanionCapabilityGrantRequestService({ requestStore, grantStore: grants, registryStore: registry, gateway, now: clock.now });
  return { db, clock, registry, invocations, grants, requestStore, service, gateway, handler, builtinId };
}

/**
 * R1: real loopback HTTP owner route (a pure-JS createRouteContext literal is no longer
 * branded into the WeakMap human-gate registry). One throwaway server per decision.
 */
async function ownerDecisionViaLoopback(
  env: Env,
  decision: "allow" | "deny" | "cancel",
  id: string,
): Promise<DomainResult<import("../src/domain/companion-capability-grant-request.ts").CompanionCapabilityGrantRequestView>> {
  const loop = await openOwnerRouteLoopback(routeHelpers, { principalId: "human-owner-p0-service" });
  try {
    return await loop.call((rctx: any) => {
      if (decision === "allow") return env.service.decideFromAuthenticatedOwnerRoute(rctx, id, "allow");
      if (decision === "deny") return env.service.decideFromAuthenticatedOwnerRoute(rctx, id, "deny");
      return env.service.cancelFromAuthenticatedOwnerRoute(rctx, id);
    });
  } finally {
    await loop.close();
  }
}

function allowViaOwner(env: Env, id: string) {
  return ownerDecisionViaLoopback(env, "allow", id);
}

function denyViaOwner(env: Env, id: string) {
  return ownerDecisionViaLoopback(env, "deny", id);
}

function cancelViaOwner(env: Env, id: string) {
  return ownerDecisionViaLoopback(env, "cancel", id);
}

const BINDING = (env: Env) => ({ capabilityId: env.builtinId, scope: "global:read", callId: "call-1", agentId: "agent-1", sessionId: "sess-1" });

function submit(env: Env, over: Record<string, unknown> = {}) {
  return env.service.submit({ ...BINDING(env), ...over } as never);
}

function expectOk<T>(r: DomainResult<T>): T {
  if (!r.ok) throw new Error(`expected ok got ${r.code}: ${r.message}`);
  expect(r.effects).toEqual([]);
  return r.data;
}

function expectCode(r: DomainResult<unknown>, code: string): void {
  expect(r.ok).toBe(false);
  if (!r.ok) expect(r.code).toBe(code);
}

function count(env: Env, table: string): number {
  return Number((env.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);
}

function accepted(env: Env, over: Record<string, unknown> = {}): string {
  return expectOk(submit(env, over)).requestId;
}

describe("CompanionCapabilityGrantRequestService — owner approval flow (T09–T26)", () => {
  it("T09: submit returns pending view; no grant, no invocation, no handler", () => {
    const env = makeEnv();
    const r = submit(env);
    const v = expectOk(r);
    expect(v.state).toBe("pending");
    expect(v.requestedAt).toBe(T0);
    expect(v.expiresAt).toBe("2026-12-23T10:00:00.000Z");
    expect(v.requestId).toMatch(/^crq_[A-Za-z0-9_-]{1,124}$/);
    expect(env.service.listPending().ok && env.service.listPending().data!.pendingCount).toBe(1);
    expect(count(env, "sf_companion_capability_grants")).toBe(0);
    expect(count(env, "sf_companion_capability_invocations")).toBe(0);
    expect(env.handler).not.toHaveBeenCalled();
  });

  it("T10: submit strict whitelist: unknown/missing fields, bad values → GRANT_REQUEST_INVALID zero write", () => {
    const env = makeEnv();
    for (const bad of [
      { note: "x" }, { ownerId: "x" }, { reason: "x" }, { actor: "x" }, { now: T0 }, { allowAuto: true },
      { callId: "" }, { callId: "has space" }, { scope: "global:*" }, { capabilityId: "bad" }, { ttlMs: 0 }, { ttlMs: 7 * 24 * 60 * 60 * 1000 + 1 },
      { ttlMs: 1.5 }, { callId: "a".repeat(129) },
    ]) expectCode(submit(env, bad), "GRANT_REQUEST_INVALID");
    expect(count(env, "sf_companion_capability_grant_requests")).toBe(0);
    expect(submit(env, { ttlMs: 1, sessionId: "sess-a" }).ok).toBe(true);
    expect(expectOk(submit(env, { ttlMs: 120000, callId: "call-b", sessionId: "sess-b" })).expiresAt).toBe("2026-12-22T10:02:00.000Z");
  });

  it("T11: submit gates — unknown not found, policy deny, auto_allowed not required, unsafe write manifest cannot execute", async () => {
    const env = makeEnv({ configure: false });
    expectCode(submit(env, { capabilityId: "cp_missing" }), "GRANT_REQUEST_NOT_FOUND");
    expectCode(submit(env), "GRANT_REQUEST_POLICY_DENIED");
    const env2 = makeEnv();
    env2.registry.configureCapabilityOwner({ capabilityId: env2.builtinId, enabled: true, allowAuto: true, allowedScopes: ["global:read"], now: env2.clock.now() });
    expectCode(submit(env2), "GRANT_REQUEST_NOT_REQUIRED");
    const reg = env2.registry.registerCapability({
      sourceId: "hostfixture.write", toolName: "write_fixture", displayName: "写测试", description: "unsafe",
      source: "plugin", sourceRef: "fixture://write", riskClass: "write", effectKind: "local_write",
      idempotent: false, toolProvider: "host_gateway", inputSchema: { type: "object", properties: {} },
      productionReady: true, enabled: true,
    });
    if (!reg.ok) throw new Error(reg.code);
    env2.registry.configureCapabilityOwner({ capabilityId: reg.data.id, enabled: true, allowAuto: false, allowedScopes: ["global:read"], now: env2.clock.now() });
    const writeSubmit = submit(env2, { capabilityId: reg.data.id, callId: "call-write" });
    expect(writeSubmit.ok).toBe(true);
    if (writeSubmit.ok) {
      const writeLoop = await openOwnerRouteLoopback(routeHelpers, { principalId: "human-owner-p0-service" });
      const writeAllow = await writeLoop.call((rctx: any) =>
        env2.service.decideFromAuthenticatedOwnerRoute(rctx, writeSubmit.data.requestId, "allow"));
      await writeLoop.close();
      expect(writeAllow.ok).toBe(true);
      const writeExec = await env2.gateway.executeTicketAuthorized(reg.data.id, { scope: "global:read", args: {} });
      expect(writeExec.ok).toBe(false);
    }
    expect(env2.handler).not.toHaveBeenCalled();
  });

  it("T12: submit idempotent on same (owner,session,call), conflict on changed values, and pending limits", () => {
    const env = makeEnv();
    const a = expectOk(submit(env));
    expect(expectOk(submit(env)).requestId).toBe(a.requestId);
    expect(count(env, "sf_capability_approval_tickets")).toBe(1);
    expectCode(submit(env, { agentId: "agent-other" }), "GRANT_REQUEST_CONFLICT");
    expectCode(submit(env, { callId: "call-2" }), "GRANT_REQUEST_LIMIT_EXCEEDED");
    const env2 = makeEnv();
    for (let i = 0; i < 20; i += 1) expectOk(submit(env2, { sessionId: `s-${i}`, callId: `c-${i}` }));
    expectCode(submit(env2, { sessionId: "s-20", callId: "c-20" }), "GRANT_REQUEST_LIMIT_EXCEEDED");
    expect(count(env2, "sf_capability_approval_tickets")).toBe(20);
  });

  it("T13: no automatic grant — submit leaves grant ledger/vault/handler untouched and allowAuto cannot slip in", () => {
    const env = makeEnv();
    const before = count(env, "sf_companion_capability_grants");
    expectOk(submit(env));
    expect(count(env, "sf_companion_capability_grants")).toBe(before);
    expect(env.service.vaultSize()).toBe(0);
    expect(env.handler).not.toHaveBeenCalled();
    expectCode(submit(env, { allowAuto: true, callId: "call-2" }), "GRANT_REQUEST_INVALID");
    expect(count(env, "sf_companion_capability_grants")).toBe(0);
  });

  it("T14: list default pending, expiry sweep first, expiresAt ASC order, limit/offset/count, other owner invisible", () => {
    const env = makeEnv();
    const a = expectOk(submit(env, { callId: "call-1", sessionId: "s1", ttlMs: 30000 }));
    const b = expectOk(submit(env, { callId: "call-2", sessionId: "s2", ttlMs: 5000 }));
    const c = expectOk(submit(env, { callId: "call-3", sessionId: "s3", ttlMs: 10000 }));
    const all = expectOk(env.service.listPending());
    expect(all.pendingCount).toBe(3);
    expect(all.items.map((x) => x.requestId)).toEqual([b.requestId, c.requestId, a.requestId]);
    env.clock.advance(5000);
    const swept = expectOk(env.service.listPending());
    expect(swept.pendingCount).toBe(2);
    expect(swept.items.map((x) => x.requestId)).toEqual([c.requestId, a.requestId]);
    expect(expectOk(env.service.listPending({ limit: 1, offset: 1 })).items[0]!.requestId).toBe(a.requestId);
    expect(env.service.listPending({ state: "bogus" }).ok).toBe(false);
    const other = new CompanionCapabilityGrantRequestStore(env.db, { ownerId: "other-owner" });
    expect(other.list().ok && other.list().data!.length).toBe(0);
  });

  it("T15: get returns view; unknown, other-owner and malformed ids are all null", () => {
    const env = makeEnv();
    const id = accepted(env);
    expect(env.service.get(id)!.requestId).toBe(id);
    expect(env.service.get("crq_unknown")).toBeNull();
    expect(env.service.get("not-an-id")).toBeNull();
    const other = new CompanionCapabilityGrantRequestStore(env.db, { ownerId: "other-owner" });
    expect(other.get(id)).toBeNull();
  });

  it("T16: RequestView has exactly the 12-key whitelist; no token/grantId in view, rows or JSON", () => {
    const env = makeEnv();
    const id = accepted(env);
    expect(Object.keys(env.service.get(id)!).sort()).toEqual([
      "agentId", "callId", "capabilityId", "consumedAt", "decidedAt", "expiresAt", "grantExpiresAt",
      "requestId", "requestedAt", "scope", "sessionId", "state",
    ].sort());
    expect(JSON.stringify(env.service.get(id))).not.toMatch(/grantId|ownerId|grantRef|token/);
    const text = JSON.stringify(env.db.prepare("SELECT * FROM sf_companion_capability_grant_requests").all());
    expect(text).not.toMatch(/grt_|[0-9a-f]{64}/);
  });

  // P0 安全语义升级：原 decideAsOwner/grant 代批路径已废除，以下改为走真实认证 owner 路由 +
  // 新审批票据（sf_capability_approval_tickets）契约。
  it("T17: authenticated owner allow consumes the ticket and enqueues exactly one command (no grant minted)", async () => {
    const env = makeEnv();
    const id = accepted(env);
    const v = expectOk(await allowViaOwner(env, id));
    expect(v.state).toBe("consumed");
    expect(v.decidedAt).toBe(T0);
    expect(v.grantExpiresAt).toBeNull();
    expect("grantId" in v).toBe(false);
    const ticket = env.service.getTicket(id)!;
    expect(ticket.status).toBe("consumed");
    expect(ticket.humanActorId).toBe("human-owner-p0-service");
    expect(ticket.decision).toBe("allow");
    expect(count(env, "sf_companion_capability_grants")).toBe(0);
    expect(count(env, "sf_capability_execution_commands")).toBe(1);
    expect(env.handler).not.toHaveBeenCalled();
  });

  it("T18: ticket mode has no in-memory vault; a fresh service still sees the consumed ticket (redeemForToolCall is unsupported)", async () => {
    const env = makeEnv();
    const id = accepted(env);
    expectOk(await allowViaOwner(env, id));
    expect(env.service.vaultSize()).toBe(0);
    const fresh = new CompanionCapabilityGrantRequestService({
      requestStore: env.requestStore, grantStore: env.grants, registryStore: env.registry, gateway: env.gateway, now: env.clock.now,
    });
    expect(fresh.usesApprovalTickets()).toBe(true);
    expect(fresh.get(id)!.state).toBe("consumed");
    expectCode(await fresh.redeemForToolCall(id, BINDING(env)), "GRANT_REQUEST_UNSUPPORTED");
    expect(env.handler).not.toHaveBeenCalled();
  });

  it("T19: two concurrent authenticated owner allow attempts have exactly one winner and one command", async () => {
    const env = makeEnv();
    const id = accepted(env);
    const ownerLoop19 = await openOwnerRouteLoopback(routeHelpers, { principalId: "human-owner-p0-service" });
    const rs = await Promise.all([
      ownerLoop19.call((rctx: any) => env.service.decideFromAuthenticatedOwnerRoute(rctx, id, "allow")),
      ownerLoop19.call((rctx: any) => env.service.decideFromAuthenticatedOwnerRoute(rctx, id, "allow")),
    ]);
    await ownerLoop19.close();
    expect(rs.filter((r) => r.ok)).toHaveLength(1);
    expect(rs.filter((r) => !r.ok).map((r) => (r as { code: string }).code)).toEqual(["TICKET_ALREADY_SETTLED"]);
    expect(count(env, "sf_capability_execution_commands")).toBe(1);
    expect(count(env, "sf_companion_capability_grants")).toBe(0);
    expect(env.service.vaultSize()).toBe(0);
  });

  it("T20: settled / unknown tickets and expired boundaries are refused with zero execution", async () => {
    const env = makeEnv();
    const id = accepted(env);
    expectOk(await allowViaOwner(env, id));
    expectCode(await allowViaOwner(env, id), "TICKET_ALREADY_SETTLED");
    expect(count(env, "sf_capability_execution_commands")).toBe(1);
    expectCode(await allowViaOwner(env, "crq_unknown"), "GRANT_REQUEST_NOT_FOUND");
    const env2 = makeEnv(); const id2 = accepted(env2, { ttlMs: 1000 }); env2.clock.advance(1000);
    expect((await allowViaOwner(env2, id2)).ok).toBe(false);
    expect(env2.service.expireDue().expiredPending).toBe(1);
    expect(env2.service.getTicket(id2)!.status).toBe("expired");
    expect(env2.service.expireDue().expiredPending).toBe(0);
    expect(count(env2, "sf_capability_execution_commands")).toBe(0);
    expect(count(env2, "sf_companion_capability_grants")).toBe(0);
  });

  it("T21: owner deny → denied / OWNER_DENIED, zero grant/invocation/handler; later allow refused", async () => {
    const env = makeEnv();
    const id = accepted(env);
    const v = expectOk(await denyViaOwner(env, id));
    expect(v.state).toBe("denied");
    expect(v.decidedAt).toBe(T0);
    const ticket = env.service.getTicket(id)!;
    expect(ticket.closeReason).toBe("OWNER_DENIED");
    expect(ticket.closedByKind).toBe("human");
    expect(count(env, "sf_companion_capability_grants")).toBe(0);
    expect(env.service.vaultSize()).toBe(0);
    expect(count(env, "sf_companion_capability_invocations")).toBe(0);
    expect(env.handler).not.toHaveBeenCalled();
    expect((await allowViaOwner(env, id)).ok).toBe(false);
  });

  it("T22: requester cancel → REQUEST_ABORTED; owner cancel → OWNER_CANCELLED; wrong binding rejected; a consumed ticket has no cancel", async () => {
    const env = makeEnv();
    const id = accepted(env);
    expectCode(env.service.cancel(id, { ...BINDING(env), callId: "wrong" }), "GRANT_REQUEST_BINDING_MISMATCH");
    const v = expectOk(env.service.cancel(id, BINDING(env)));
    expect(v.state).toBe("cancelled");
    expect(env.service.getTicket(id)!.closeReason).toBe("REQUEST_ABORTED");
    expect(count(env, "sf_companion_capability_grants")).toBe(0);
    expect((await allowViaOwner(env, id)).ok).toBe(false);
    const env2 = makeEnv(); const id2 = accepted(env2);
    const ownerCancelled = expectOk(await cancelViaOwner(env2, id2));
    expect(ownerCancelled.state).toBe("cancelled");
    expect(env2.service.getTicket(id2)!.closeReason).toBe("OWNER_CANCELLED");
    const env3 = makeEnv(); const id3 = accepted(env3); expectOk(await allowViaOwner(env3, id3));
    expectCode(env3.service.cancel(id3, BINDING(env3)), "GRANT_REQUEST_NOT_PENDING");
  });

  it("T23: ticket timeout boundary: now<expiresAt allows; now==expiresAt refused; sweep idempotent; consumed ticket is durable", async () => {
    const env = makeEnv(); const id = accepted(env, { ttlMs: 1000 }); env.clock.advance(999);
    expect(expectOk(await allowViaOwner(env, id)).state).toBe("consumed");
    const env2 = makeEnv(); const id2 = accepted(env2, { ttlMs: 1000 }); env2.clock.advance(1000);
    expect((await allowViaOwner(env2, id2)).ok).toBe(false);
    expect(env2.service.expireDue().expiredPending).toBe(1);
    expect(env2.service.getTicket(id2)!.status).toBe("expired");
    expect(env2.service.expireDue()).toEqual({ expiredPending: 0, expiredAllowed: 0 });
    expect(count(env2, "sf_capability_execution_commands")).toBe(0);
    expect(count(env2, "sf_companion_capability_grants")).toBe(0);
    env.clock.advance(30000);
    expect(env.service.expireDue().expiredPending).toBe(0);
    expect(env.service.getTicket(id)!.status).toBe("consumed");
  });

  it("T24: ticket-authorized gateway channel executes the real handler once with OWNER_GRANT audit; ticket-mode redeemForToolCall is unsupported", async () => {
    const env = makeEnv(); const id = accepted(env); expectOk(await allowViaOwner(env, id));
    expectCode(await env.service.redeemForToolCall(id, BINDING(env)), "GRANT_REQUEST_UNSUPPORTED");
    const ex = await env.gateway.executeTicketAuthorized(env.builtinId, { scope: "global:read", args: {} });
    const data = expectOk(ex);
    expect(data.outcome).toBe("executed");
    expect(data.executedVia).toBe("owner_grant");
    expect(env.handler).toHaveBeenCalledTimes(1);
    const inv = env.db.prepare("SELECT outcome, reason_code, attempt_id FROM sf_companion_capability_invocations ORDER BY seq").all() as Array<Record<string, unknown>>;
    expect(inv.map((x) => x.outcome)).toEqual(["started", "executed"]);
    expect(inv.every((x) => x.reason_code === "OWNER_GRANT")).toBe(true);
    expect(inv[0]!.attempt_id).toBe(inv[1]!.attempt_id);
  });

  it("T25: ticket-mode redeemForToolCall refuses unconditionally; cancel binding mismatch rejected; unknown not found", async () => {
    const env = makeEnv(); const id = accepted(env);
    expectCode(await env.service.redeemForToolCall(id, BINDING(env)), "GRANT_REQUEST_UNSUPPORTED");
    for (const wrong of [{ callId: "other" }, { agentId: "other" }, { sessionId: "other" }, { scope: "other:read" }, { capabilityId: "cp_other" }]) {
      expectCode(env.service.cancel(id, { ...BINDING(env), ...wrong }), "GRANT_REQUEST_BINDING_MISMATCH");
    }
    expect(env.service.getTicket(id)!.status).toBe("pending");
    expect(env.handler).not.toHaveBeenCalled();
    expectCode(env.service.cancel("crq_unknown", BINDING(env)), "GRANT_REQUEST_NOT_FOUND");
  });

  it("T26: ticket single-use; concurrent one winner; live policy denial stops execution; handler error leaves ticket consumed", async () => {
    const env = makeEnv(); const id = accepted(env); expectOk(await allowViaOwner(env, id));
    expectCode(await allowViaOwner(env, id), "TICKET_ALREADY_SETTLED");
    expect(count(env, "sf_capability_execution_commands")).toBe(1);
    expect(env.handler).not.toHaveBeenCalled();

    const env2 = makeEnv(); const id2 = accepted(env2);
    const ownerLoop26 = await openOwnerRouteLoopback(routeHelpers, { principalId: "human-owner-p0-service" });
    const both = await Promise.all([
      ownerLoop26.call((rctx: any) => env2.service.decideFromAuthenticatedOwnerRoute(rctx, id2, "allow")),
      ownerLoop26.call((rctx: any) => env2.service.decideFromAuthenticatedOwnerRoute(rctx, id2, "allow")),
    ]);
    await ownerLoop26.close();
    expect(both.filter((x) => x.ok)).toHaveLength(1);
    expect(count(env2, "sf_capability_execution_commands")).toBe(1);

    const env3 = makeEnv(); const id3 = accepted(env3); expectOk(await allowViaOwner(env3, id3));
    env3.registry.configureCapabilityOwner({ capabilityId: env3.builtinId, enabled: false, allowAuto: false, allowedScopes: ["global:read"], now: env3.clock.now() });
    const denied = await env3.gateway.executeTicketAuthorized(env3.builtinId, { scope: "global:read", args: {} });
    expect(denied.ok).toBe(false);
    expect(env3.handler).not.toHaveBeenCalled();

    const throwing = vi.fn(() => { throw new Error("boom"); });
    const env4 = makeEnv({ handler: throwing }); const id4 = accepted(env4); expectOk(await allowViaOwner(env4, id4));
    const failed = await env4.gateway.executeTicketAuthorized(env4.builtinId, { scope: "global:read", args: {} });
    expect(failed.ok).toBe(false);
    expect(throwing).toHaveBeenCalledTimes(1);
    expect(env4.service.getTicket(id4)!.status).toBe("consumed");
  });
});
