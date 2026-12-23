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
    expect(v.expiresAt).toBe("2026-12-22T10:01:00.000Z");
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
      { callId: "" }, { callId: "has space" }, { scope: "global:*" }, { capabilityId: "bad" }, { ttlMs: 0 }, { ttlMs: 120001 },
      { ttlMs: 1.5 }, { callId: "a".repeat(129) },
    ]) expectCode(submit(env, bad), "GRANT_REQUEST_INVALID");
    expect(count(env, "sf_companion_capability_grant_requests")).toBe(0);
    expect(submit(env, { ttlMs: 1, sessionId: "sess-a" }).ok).toBe(true);
    expect(expectOk(submit(env, { ttlMs: 120000, callId: "call-b", sessionId: "sess-b" })).expiresAt).toBe("2026-12-22T10:02:00.000Z");
  });

  it("T11: submit gates — unknown not found, policy deny, auto_allowed not required, unsafe manifest unsupported", () => {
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
    expectCode(submit(env2, { capabilityId: reg.data.id, callId: "call-write" }), "GRANT_REQUEST_UNSUPPORTED");
  });

  it("T12: submit idempotent on same (owner,session,call), conflict on changed values, and pending limits", () => {
    const env = makeEnv();
    const a = expectOk(submit(env));
    expect(expectOk(submit(env)).requestId).toBe(a.requestId);
    expect(count(env, "sf_companion_capability_grant_requests")).toBe(1);
    expectCode(submit(env, { agentId: "agent-other" }), "GRANT_REQUEST_CONFLICT");
    expectCode(submit(env, { callId: "call-2" }), "GRANT_REQUEST_LIMIT_EXCEEDED");
    const env2 = makeEnv();
    for (let i = 0; i < 20; i += 1) expectOk(submit(env2, { sessionId: `s-${i}`, callId: `c-${i}` }));
    expectCode(submit(env2, { sessionId: "s-20", callId: "c-20" }), "GRANT_REQUEST_LIMIT_EXCEEDED");
    expect(count(env2, "sf_companion_capability_grant_requests")).toBe(20);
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

  it("T17: decideAsOwner allow mints exactly one bound grant; state allowed, decidedAt now, no grantId in view", () => {
    const env = makeEnv();
    const id = accepted(env);
    const v = expectOk(env.service.decideAsOwner(id, "allow"));
    expect(v.state).toBe("allowed");
    expect(v.decidedAt).toBe(T0);
    expect(v.grantExpiresAt).toBe("2026-12-22T10:00:30.000Z");
    expect("grantId" in v).toBe(false);
    const row = env.requestStore.get(id)!;
    expect(row.grantRef).toBeTruthy();
    const grant = env.grants.peek(row.grantRef!)!;
    expect(grant.capabilityId).toBe(env.builtinId);
    expect(grant.scope).toBe("global:read");
    expect(grant.callId).toBe("call-1");
    expect(grant.agentId).toBe("agent-1");
    expect(grant.sessionId).toBe("sess-1");
    expect(grant.issuedAt).toBe(v.decidedAt);
    expect(grant.expiresAt).toBe(v.grantExpiresAt);
    expect(grant.outcome).toBe("issued");
    expect(count(env, "sf_companion_capability_grants")).toBe(1);
  });

  it("T18: plaintext token is only in the in-memory vault; a fresh service gets GRANT_REQUEST_TOKEN_UNAVAILABLE", async () => {
    const env = makeEnv();
    const id = accepted(env);
    expectOk(env.service.decideAsOwner(id, "allow"));
    expect(env.service.vaultSize()).toBe(1);
    const fresh = new CompanionCapabilityGrantRequestService({
      requestStore: env.requestStore, grantStore: env.grants, registryStore: env.registry, gateway: env.gateway, now: env.clock.now,
    });
    expectCode(await fresh.redeemForToolCall(id, BINDING(env)), "GRANT_REQUEST_TOKEN_UNAVAILABLE");
    expect(env.handler).not.toHaveBeenCalled();
  });

  it("T19: two concurrent allow attempts have exactly one winner and one grant", async () => {
    const env = makeEnv();
    const id = accepted(env);
    const rs = await Promise.all([Promise.resolve().then(() => env.service.decideAsOwner(id, "allow")), Promise.resolve().then(() => env.service.decideAsOwner(id, "allow"))]);
    expect(rs.filter((r) => r.ok)).toHaveLength(1);
    expect(rs.filter((r) => !r.ok).map((r) => (r as { code: string }).code)).toEqual(["GRANT_REQUEST_NOT_PENDING"]);
    expect(count(env, "sf_companion_capability_grants")).toBe(1);
    expect(env.service.vaultSize()).toBe(1);
  });

  it("T20: allow on allowed/denied/cancelled is NOT_PENDING; unknown is NOT_FOUND; at expiry returns EXPIRED with zero grant", () => {
    const env = makeEnv();
    const id = accepted(env);
    expectOk(env.service.decideAsOwner(id, "allow"));
    expectCode(env.service.decideAsOwner(id, "allow"), "GRANT_REQUEST_NOT_PENDING");
    expect(count(env, "sf_companion_capability_grants")).toBe(1);
    expectCode(env.service.decideAsOwner("crq_unknown", "allow"), "GRANT_REQUEST_NOT_FOUND");
    const env2 = makeEnv(); const id2 = accepted(env2, { ttlMs: 1000 }); env2.clock.advance(1000);
    expectCode(env2.service.decideAsOwner(id2, "allow"), "GRANT_REQUEST_EXPIRED");
    expect(env2.requestStore.get(id2)!.state).toBe("expired");
    expect(count(env2, "sf_companion_capability_grants")).toBe(0);
  });

  it("T21: deny → OWNER_DENIED, no grant/vault/invocation/handler; later allow → NOT_PENDING", () => {
    const env = makeEnv();
    const id = accepted(env);
    const v = expectOk(env.service.decideAsOwner(id, "deny"));
    expect(v.state).toBe("denied");
    expect(v.decidedAt).toBe(T0);
    expect(env.requestStore.get(id)!.closeReason).toBe("OWNER_DENIED");
    expect(count(env, "sf_companion_capability_grants")).toBe(0);
    expect(env.service.vaultSize()).toBe(0);
    expect(count(env, "sf_companion_capability_invocations")).toBe(0);
    expect(env.handler).not.toHaveBeenCalled();
    expectCode(env.service.decideAsOwner(id, "allow"), "GRANT_REQUEST_NOT_PENDING");
  });

  it("T22: requester cancel and owner cancel both pending→cancelled (OWNER_CANCELLED); wrong binding rejected; allowed has no cancel", () => {
    const env = makeEnv();
    const id = accepted(env);
    expectCode(env.service.cancel(id, { ...BINDING(env), callId: "wrong" }), "GRANT_REQUEST_BINDING_MISMATCH");
    const v = expectOk(env.service.cancel(id, BINDING(env)));
    expect(v.state).toBe("cancelled");
    expect(env.requestStore.get(id)!.closeReason).toBe("OWNER_CANCELLED");
    expect(count(env, "sf_companion_capability_grants")).toBe(0);
    expectCode(env.service.decideAsOwner(id, "allow"), "GRANT_REQUEST_NOT_PENDING");
    const env2 = makeEnv(); const id2 = accepted(env2); expectOk(env2.service.decideAsOwner(id2, "allow"));
    expectCode(env2.service.cancelAsOwner(id2), "GRANT_REQUEST_NOT_PENDING");
  });

  it("T23: timeout boundary now<expiresAt allows; now==expiresAt expires with 0 grant; sweep idempotent; allowed grant expiry → GRANT_EXPIRED_UNUSED", async () => {
    const env = makeEnv(); const id = accepted(env, { ttlMs: 1000 }); env.clock.advance(999);
    expect(expectOk(env.service.decideAsOwner(id, "allow")).state).toBe("allowed");
    const env2 = makeEnv(); const id2 = accepted(env2, { ttlMs: 1000 }); env2.clock.advance(1000);
    expectCode(env2.service.decideAsOwner(id2, "allow"), "GRANT_REQUEST_EXPIRED");
    expect(env2.requestStore.get(id2)!.state).toBe("expired");
    expect(count(env2, "sf_companion_capability_grants")).toBe(0);
    env2.clock.advance(30000);
    const idle = env2.service.expireDue();
    expect(idle).toEqual({ expiredPending: 0, expiredAllowed: 0 });
    env.clock.advance(30000);
    expect(env.service.expireDue().expiredAllowed).toBe(1);
    expect(env.requestStore.get(id)!.state).toBe("expired");
    expectCode(await env.service.redeemForToolCall(id, BINDING(env)), "GRANT_REQUEST_EXPIRED");
  });

  it("T24: redeemForToolCall executes the real gateway with owner_grant and marks consumed", async () => {
    const env = makeEnv(); const id = accepted(env); expectOk(env.service.decideAsOwner(id, "allow"));
    const result = await env.service.redeemForToolCall(id, BINDING(env));
    const data = expectOk(result);
    expect(data.outcome).toBe("executed");
    expect(data.executedVia).toBe("owner_grant");
    expect(env.handler).toHaveBeenCalledTimes(1);
    const row = env.requestStore.get(id)!;
    expect(row.state).toBe("consumed");
    const grant = env.grants.peek(row.grantRef!)!;
    expect(grant.outcome).toBe("consumed");
    expect(row.consumedAt).toBe(grant.consumedAt);
    expect(row.lastAuditId).toBe(data.auditId);
    const inv = env.db.prepare("SELECT outcome, reason_code, attempt_id FROM sf_companion_capability_invocations ORDER BY seq").all() as Array<Record<string, unknown>>;
    expect(inv.map((x) => x.outcome)).toEqual(["started", "executed"]);
    expect(inv.every((x) => x.reason_code === "OWNER_GRANT")).toBe(true);
    expect(inv[0]!.attempt_id).toBe(inv[1]!.attempt_id);
  });

  it("T25: redeem binding mismatch on each field → GRANT_REQUEST_BINDING_MISMATCH, grant untouched; unknown → NOT_FOUND", async () => {
    const env = makeEnv(); const id = accepted(env); expectOk(env.service.decideAsOwner(id, "allow"));
    for (const wrong of [{ callId: "other" }, { agentId: "other" }, { sessionId: "other" }, { scope: "other:read" }, { capabilityId: "cp_other" }]) {
      expectCode(await env.service.redeemForToolCall(id, { ...BINDING(env), ...wrong }), "GRANT_REQUEST_BINDING_MISMATCH");
    }
    expect(env.handler).not.toHaveBeenCalled();
    expect(env.grants.peek(env.requestStore.get(id)!.grantRef!)!.outcome).toBe("issued");
    expectCode(await env.service.redeemForToolCall("crq_unknown", BINDING(env)), "GRANT_REQUEST_NOT_FOUND");
  });

  it("T26: once-only consumption, concurrent one winner, gateway pre-deny leaves allowed, handler error still consumed", async () => {
    const env = makeEnv(); const id = accepted(env); expectOk(env.service.decideAsOwner(id, "allow"));
    expectOk(await env.service.redeemForToolCall(id, BINDING(env)));
    const again = await env.service.redeemForToolCall(id, BINDING(env));
    expectCode(again, "GRANT_REQUEST_NOT_PENDING");
    expect(env.handler).toHaveBeenCalledTimes(1);
    expect(env.requestStore.get(id)!.state).toBe("consumed");

    const env2 = makeEnv(); const id2 = accepted(env2); expectOk(env2.service.decideAsOwner(id2, "allow"));
    const both = await Promise.all([env2.service.redeemForToolCall(id2, BINDING(env2)), env2.service.redeemForToolCall(id2, BINDING(env2))]);
    expect(both.filter((x) => x.ok)).toHaveLength(1);
    expect(env2.handler).toHaveBeenCalledTimes(1);

    const env3 = makeEnv(); const id3 = accepted(env3); expectOk(env3.service.decideAsOwner(id3, "allow"));
    env3.registry.configureCapabilityOwner({ capabilityId: env3.builtinId, enabled: false, allowAuto: false, allowedScopes: ["global:read"], now: env3.clock.now() });
    expectCode(await env3.service.redeemForToolCall(id3, BINDING(env3)), "CAPABILITY_DENIED");
    expect(env3.requestStore.get(id3)!.state).toBe("allowed");
    expect(env3.grants.peek(env3.requestStore.get(id3)!.grantRef!)!.outcome).toBe("issued");

    const throwing = vi.fn(() => { throw new Error("boom"); });
    const env4 = makeEnv({ handler: throwing }); const id4 = accepted(env4); expectOk(env4.service.decideAsOwner(id4, "allow"));
    expectCode(await env4.service.redeemForToolCall(id4, BINDING(env4)), "CAPABILITY_EXECUTION_FAILED");
    expect(env4.requestStore.get(id4)!.state).toBe("consumed");
    expect(env4.grants.peek(env4.requestStore.get(id4)!.grantRef!)!.outcome).toBe("consumed");
    expect(throwing).toHaveBeenCalledTimes(1);
  });
});
