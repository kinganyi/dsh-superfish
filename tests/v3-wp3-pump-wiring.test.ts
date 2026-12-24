/**
 * 3.0 P0-06 — host ticket execution pump wiring evidence.
 *
 * Drives the real host assembly factory (`createCompanionCapabilityTicketExecutionRuntime` in
 * src/host/index.ts) over a fresh os.tmpdir() sqlite file: submit -> authenticated owner route
 * allow -> command queued -> pump executes the capability handler exactly once and the result
 * is readable back. Then simulates a process restart (new store/pump instances) over a queued
 * pre-crash command and proves it resumes exactly once without re-running a settled one.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine.ts";
import { ensureMigrations } from "../src/storage/migrator.ts";
import { CompanionCapabilityRegistryStore } from "../src/storage/companion-capability-registry-store.ts";
import { CompanionCapabilityInvocationStore } from "../src/storage/companion-capability-invocation-store.ts";
import { CompanionCapabilityGrantStore } from "../src/storage/companion-capability-grant-store.ts";
import { CompanionCapabilityGrantRequestStore } from "../src/storage/companion-capability-grant-request-store.ts";
import { CompanionCapabilityGateway } from "../src/app/companion-capability-gateway.ts";
import { CompanionCapabilityGrantRequestService } from "../src/app/companion-capability-grant-request-service.ts";
import {
  COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY,
  registerCompanionBuiltinCapabilities,
} from "../src/app/companion-capability-builtin.ts";
import { createRouteContext } from "../src/host/route-helpers.ts";
import { applyForTest, createCompanionCapabilityTicketExecutionRuntime } from "../src/host/index.ts";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import { applyHandoffDrafts } from "../scripts/verify-3.0-p0-security.mjs";

const OWNER = "owner-pump-wiring-test";
const T0 = "2026-12-24T00:00:00.000Z";
const SCOPE = "global:read";
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) { try { cleanups.pop()!(); } catch { /* best effort */ } }
});

function ownerRoute(principalId = "human-owner-pump") {
  const rctx = createRouteContext({
    req: {}, res: {},
    peer: { principal: { kind: "owner", id: principalId } },
    method: "POST", subpath: "/companion/tool-capabilities/owner/requests/x/allow",
    seg: [], sp: new URLSearchParams(), isOwner: true, startedMs: Date.now(),
    deps: { engine: {}, outbox: {} },
  });
  if (!rctx.requireOwner()) throw new Error("owner route requireOwner() false");
  return rctx;
}

interface Wiring {
  readonly db: SqlDatabase;
  readonly registry: CompanionCapabilityRegistryStore;
  readonly gateway: CompanionCapabilityGateway;
  readonly runtime: ReturnType<typeof createCompanionCapabilityTicketExecutionRuntime>;
  readonly service: CompanionCapabilityGrantRequestService;
  readonly builtinId: string;
  readonly handlerCalls: () => number;
  readonly handlerArgs: () => unknown[];
  readonly clock: { now: () => string };
}

function bootWiring(serviceOptions: { withKickHook?: boolean } = {}): Wiring {
  const dir = mkdtempSync(join(tmpdir(), "sf-wp3-pump-wiring-"));
  cleanups.push(() => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 }); } catch { /* ignore */ } });
  const db = openSqlite(join(dir, "control.sqlite"));
  cleanups.push(() => { try { db.close(); } catch { /* ignore */ } });
  ensureMigrations(db, "control");
  applyHandoffDrafts(db);
  const clock = { now: () => T0 };
  const registry = new CompanionCapabilityRegistryStore(db, { ownerId: OWNER, now: clock.now });
  if (!registerCompanionBuiltinCapabilities(registry).ok) throw new Error("register builtin failed");
  const builtinId = registry.listCapabilities().find((x) => x.stableKey === COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY)!.id;
  if (!registry.configureCapabilityOwner({
    capabilityId: builtinId, enabled: true, allowAuto: false, allowedScopes: [SCOPE], now: clock.now(),
  }).ok) throw new Error("configureCapabilityOwner failed");
  let calls = 0;
  const argsSeen: unknown[] = [];
  const gateway = new CompanionCapabilityGateway({
    registryStore: registry,
    invocationsStore: new CompanionCapabilityInvocationStore(db, { ownerId: OWNER, now: clock.now }),
    grantsStore: new CompanionCapabilityGrantStore(db, { ownerId: OWNER, now: clock.now }),
    handlers: { [COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY]: (args?: unknown) => {
      calls += 1; argsSeen.push(args); return { service: "superfish", readOnly: true };
    } },
    now: clock.now, monotonicNowMs: () => 0,
  });
  const runtime = createCompanionCapabilityTicketExecutionRuntime({
    db, registryStore: registry, gateway, now: clock.now,
  });
  const requestStore = new CompanionCapabilityGrantRequestStore(db, { ownerId: OWNER, now: clock.now });
  const service = new CompanionCapabilityGrantRequestService({
    requestStore,
    grantStore: new CompanionCapabilityGrantStore(db, { ownerId: OWNER, now: clock.now }),
    registryStore: registry,
    gateway,
    approvalTicketStore: runtime.ticketStore,
    ...(serviceOptions.withKickHook !== false ? { onCommandEnqueued: () => runtime.kick() } : {}),
    now: clock.now,
  });
  return { db, registry, gateway, runtime, service, builtinId, handlerCalls: () => calls, handlerArgs: () => argsSeen, clock };
}

async function waitForCall(g: Wiring, min: number): Promise<void> {
  const start = Date.now();
  while (g.handlerCalls() < min && Date.now() - start < 2000) {
    await new Promise((r) => setTimeout(r, 2));
  }
}

describe("3.0 P0-06 ticket execution pump host wiring", () => {
  it("submit -> authenticated owner allow -> command queued -> pump runs the handler exactly once -> result readable", async () => {
    const g = bootWiring();
    expect(g.service.usesApprovalTickets()).toBe(true);
    const submitted = g.service.submit({
      capabilityId: g.builtinId, scope: SCOPE, callId: "call-wire-1", agentId: "agent-wire", sessionId: "sess-wire",
    });
    expect(submitted.ok).toBe(true);
    if (!submitted.ok) return;
    const ticketId = submitted.data.requestId;
    const allowed = g.service.decideFromAuthenticatedOwnerRoute(ownerRoute(), ticketId, "allow");
    expect(allowed.ok).toBe(true);
    if (!allowed.ok) return;

    await waitForCall(g, 1);
    expect(g.handlerCalls()).toBe(1);
    expect(g.handlerArgs()[0]).toEqual({});
    const info = g.service.getTicketExecutionResult(ticketId);
    expect(info?.ticketStatus).toBe("consumed");
    expect(info?.commandState).toBe("succeeded");
    expect(info?.errorCode).toBeNull();
    expect(info?.result).toEqual({ service: "superfish", readOnly: true });

    const again = await g.runtime.runOnce();
    expect(again.claimed).toBe(0);
    expect(g.handlerCalls()).toBe(1);
  }, 60_000);

  it("simulated process restart: a queued pre-crash command is resumed exactly once by a new store/pump instance and never re-run", async () => {
    const g = bootWiring({ withKickHook: false });
    const submitted = g.service.submit({
      capabilityId: g.builtinId, scope: SCOPE, callId: "call-wire-restart", agentId: "agent-wire", sessionId: "sess-wire-r",
    });
    expect(submitted.ok).toBe(true);
    if (!submitted.ok) return;
    const ticketId = submitted.data.requestId;
    const allowed = g.service.decideFromAuthenticatedOwnerRoute(ownerRoute(), ticketId, "allow");
    expect(allowed.ok).toBe(true);
    if (!allowed.ok) return;
    const queued = g.runtime.ticketStore.getCommandByTicket(ticketId);
    expect(queued?.state).toBe("queued");
    expect(g.handlerCalls()).toBe(0);

    // Simulate a process restart: brand-new store/pump instances over the same sqlite file.
    const restarted = createCompanionCapabilityTicketExecutionRuntime({
      db: g.db, registryStore: g.registry, gateway: g.gateway, now: g.clock.now,
    });
    await restarted.startup();
    expect(g.handlerCalls()).toBe(1);
    const after = restarted.ticketStore.getTicketExecutionResult(ticketId);
    expect(after?.commandState).toBe("succeeded");
    expect(after?.result).toEqual({ service: "superfish", readOnly: true });
    const more = await restarted.runOnce();
    expect(more.claimed).toBe(0);
    expect(g.handlerCalls()).toBe(1);
    restarted.dispose();
  }, 60_000);

  it("runtime.startup() reconciles/sweeps/cleans legacy open grants and does not throw; disposed runtime is inert", async () => {
    const g = bootWiring();
    const grants = new CompanionCapabilityGrantStore(g.db, { ownerId: OWNER, now: g.clock.now });
    const issued = grants.issue({
      capabilityId: g.builtinId, scope: SCOPE, callId: "call-wire-cut", agentId: "agent-wire", sessionId: "sess-wire-c",
      ttlMs: 300000, now: g.clock.now(),
    });
    expect(issued.ok).toBe(true);
    await expect(g.runtime.startup()).resolves.toBeUndefined();
    const audit = g.db.prepare(
      "SELECT COUNT(*) AS n FROM sf_audit WHERE action = 'P0_CUTOVER_LEGACY_OPEN_GRANT'",
    ).get() as { n: number };
    expect(Number(audit.n)).toBeGreaterThanOrEqual(1);
    g.runtime.dispose();
    expect(g.runtime.isDisposed()).toBe(true);
    expect(await g.runtime.runOnce()).toEqual({ claimed: 0, succeeded: 0, failed: 0 });
  }, 60_000);

  it("applyForTest host boot wires the ticket runtime only when the ticket tables exist (usesApprovalTickets true, end-to-end works)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sf-wp3-pump-wiring-host-"));
    cleanups.push(() => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 }); } catch { /* ignore */ } });
    writeFileSync(join(dir, "companion-v2.json"), JSON.stringify({
      enabled: true,
      context: {
        inputWindowTokens: 14_848, outputReserveTokens: 1_024, safetyMarginTokens: 512,
        toolSchemaReserveTokens: 0, stream: false, windowSource: "host-tool-loop-test-window",
      },
      attempt: false,
    }), "utf8");
    const pre = SqliteStorage.open({ dataDir: dir, lock: false, memoryAccessRetention: false });
    applyHandoffDrafts(pre.controlDb);
    pre.close();
    const ctx = { get(): unknown { return undefined; }, logger: { info() {}, warn() {}, error() {} } };
    const handle = applyForTest(ctx as never, { dataDir: dir, aiWorkerEnabled: false, corpusBackfillOnBoot: false, stationRelayOnBoot: false });
    try {
      expect(handle.companionCapabilityTicketRuntime).toBeDefined();
      expect(handle.companionCapabilityGrantRequestService!.usesApprovalTickets()).toBe(true);
      const registry = handle.companionCapabilityRegistry!;
      const builtinId = registry.listCapabilities()[0]!.id;
      expect(registry.configureCapabilityOwner({
        capabilityId: builtinId, enabled: true, allowAuto: false, allowedScopes: ["global:read"], expectedConfigVersion: 0,
      }).ok).toBe(true);
      const service = handle.companionCapabilityGrantRequestService!;
      const submitted = service.submit({
        capabilityId: builtinId, scope: "global:read", callId: "call-host-wire-1",
        agentId: "agent-host-wire", sessionId: "sess-host-wire",
      });
      expect(submitted.ok).toBe(true);
      if (!submitted.ok) return;
      const allowed = service.decideFromAuthenticatedOwnerRoute(ownerRoute(), submitted.data.requestId, "allow");
      expect(allowed.ok).toBe(true);
      let info: ReturnType<typeof service.getTicketExecutionResult> = null;
      for (let i = 0; i < 200; i += 1) {
        info = service.getTicketExecutionResult(submitted.data.requestId);
        if (info?.commandState === "succeeded" || info?.commandState === "failed") break;
        await new Promise((r) => setTimeout(r, 5));
      }
      expect(info?.ticketStatus).toBe("consumed");
      expect(info?.commandState).toBe("succeeded");
      expect(info?.result).toMatchObject({ service: "superfish", readOnly: true });
    } finally {
      await handle.disposeAsync();
    }
  }, 60_000);
});
