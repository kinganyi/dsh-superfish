/**
 * W2-B K4 — capability governance: slow-handler isolation, atomic budget reservation,
 * capability describer and the owner-only capability routes.
 *
 * All fixtures are in-memory SQLite or plain in-memory objects; no production data, network or
 * real host tool is touched.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { openSqlite } from "../src/storage/sqlite-engine.ts";
import { ensureMigrations } from "../src/storage/migrator.ts";
import { CompanionCapabilityRegistryStore } from "../src/storage/companion-capability-registry-store.ts";
import { CompanionCapabilityInvocationStore } from "../src/storage/companion-capability-invocation-store.ts";
import type { CompanionCapabilityHandler } from "../src/app/companion-capability-gateway.ts";
import { CompanionCapabilityGateway } from "../src/app/companion-capability-gateway.ts";
import { BudgetReservationLedger } from "../src/app/capabilities/budget-reservation.ts";
import {
  CapabilityDescriber,
  buildCapabilityCatalog,
  describeParameters,
  toolFilterReason,
} from "../src/app/capabilities/capability-describer.ts";
import { createW24CapabilityRouter } from "../src/host/routes/w24-capability-routes.ts";

const OWNER = "owner-w2b-cap";
const T0 = "2026-12-27T10:00:00.000Z";
const cleanups: Array<() => void> = [];

afterEach(() => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    try { cleanups.pop()!(); } catch { /* best effort */ }
  }
});

function clockAt(start = T0) {
  let ms = Date.parse(start);
  return { now: () => new Date(ms).toISOString(), ms: () => ms, advanceMs: (d: number) => { ms += d; } };
}

function makeEnv(tag = "w2b-cap") {
  const db = openSqlite(":memory:");
  cleanups.push(() => { try { db.close(); } catch { /* closed */ } });
  ensureMigrations(db, "control");
  const clock = clockAt();
  const registry = new CompanionCapabilityRegistryStore(db, { ownerId: OWNER, now: clock.now });
  const invocations = new CompanionCapabilityInvocationStore(db, { ownerId: OWNER, now: clock.now });
  return { db, clock, registry, invocations };
}

function registerCap(env: ReturnType<typeof makeEnv>, toolName: string): string {
  const result = env.registry.registerCapability({
    sourceId: "superfish",
    toolName,
    displayName: `测试能力 ${toolName}`,
    description: "W2-B K4 测试夹具",
    source: "superfish",
    sourceRef: `builtin://w2b/${toolName}`,
    riskClass: "read",
    effectKind: "none_read",
    idempotent: true,
    toolProvider: "host_gateway",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    enabled: true,
    productionReady: true,
  });
  if (!result.ok) throw new Error(`register failed: ${result.code} ${result.message}`);
  const id = result.data.id;
  const config = env.registry.configureCapabilityOwner({
    capabilityId: id, enabled: true, allowAuto: true, allowedScopes: ["global:read"], now: env.clock.now(),
  });
  if (!config.ok) throw new Error(`configure failed: ${config.code} ${config.message}`);
  return id;
}

const safeOutput = () => ({ service: "superfish", companion: "online", readOnly: true });

function makeGateway(env: ReturnType<typeof makeEnv>, handlers: Record<string, CompanionCapabilityHandler>, budgetReservations?: BudgetReservationLedger) {
  return new CompanionCapabilityGateway({
    registryStore: env.registry,
    invocationsStore: env.invocations,
    handlers,
    now: env.clock.now,
    monotonicNowMs: env.clock.ms,
    ...(budgetReservations ? { budgetReservations } : {}),
  });
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

async function settleWithin<T>(promise: Promise<T>, ms: number): Promise<T | "timeout"> {
  return Promise.race([promise, new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), ms))]);
}

describe("W2-B K4 — slow handler no longer blocks other admissions", () => {
  it("a slow handler for capability A does not block an owner-confirmed execution of the same capability", async () => {
    const env = makeEnv();
    const id = registerCap(env, "w2b.slow.a");
    const gate = deferred();
    let calls = 0;
    const handler: CompanionCapabilityHandler = vi.fn(async () => {
      calls += 1;
      if (calls === 1) await gate.promise;
      return safeOutput();
    });
    const gateway = makeGateway(env, { [id]: handler });

    const slow = gateway.execute(id, { scope: "global:read" });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(calls).toBe(1);

    const started = Date.now();
    const fast = await settleWithin(
      gateway.executeOwnerConfirmed(id, { scope: "global:read", ownerConfirmed: true }),
      800,
    );
    expect(fast).not.toBe("timeout");
    if (fast !== "timeout") {
      expect(fast.ok).toBe(true);
      if (fast.ok) expect(fast.data.outcome).toBe("executed");
    }
    expect(Date.now() - started).toBeLessThan(800);
    expect(calls).toBe(2);

    gate.resolve();
    expect((await slow).ok).toBe(true);
  });

  it("a slow handler for capability A does not block an unrelated capability B", async () => {
    const env = makeEnv();
    const idA = registerCap(env, "w2b.slow.a2");
    const idB = registerCap(env, "w2b.fast.b2");
    const gate = deferred();
    const handlerA: CompanionCapabilityHandler = vi.fn(async () => {
      await gate.promise;
      return safeOutput();
    });
    const gateway = makeGateway(env, { [idA]: handlerA, [idB]: vi.fn(async () => safeOutput()) });
    const slow = gateway.execute(idA, { scope: "global:read" });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const fast = await settleWithin(gateway.execute(idB, { scope: "global:read" }), 800);
    expect(fast).not.toBe("timeout");
    if (fast !== "timeout" && fast.ok) expect(fast.data.outcome).toBe("executed");
    gate.resolve();
    await slow;
  });
});

describe("W2-B K4 — atomic budget reservation (no oversubscription)", () => {
  it("20 concurrent tries for a capacity-1 pool: exactly one reservation is granted", () => {
    const ledger = new BudgetReservationLedger({ now: () => Date.parse(T0), defaultTtlMs: 60_000 });
    const results = Array.from({ length: 20 }, () => ledger.tryReserve({ poolId: "pool-one", capacity: 1, units: 1 }));
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok).every((r) => r.code === "BUDGET_EXHAUSTED")).toBe(true);
    expect(ledger.activeUnits("pool-one")).toBe(1);
    expect(ledger.snapshot("pool-one").pools[0]).toMatchObject({ activeCount: 1, activeUnits: 1, committed: 0, available: 0 });
  });

  it("commit converts active to used; release or TTL expiry returns the seat", () => {
    let now = Date.parse(T0);
    const ledger = new BudgetReservationLedger({ now: () => now, defaultTtlMs: 1000 });
    const first = ledger.tryReserve({ poolId: "p", capacity: 1 });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(ledger.tryReserve({ poolId: "p", capacity: 1 }).ok).toBe(false);
    expect(ledger.commit(first.reservationId)).toBe(true);
    expect(ledger.commit(first.reservationId)).toBe(false);
    expect(ledger.tryReserve({ poolId: "p", capacity: 1 }).ok).toBe(false); // committed=1 => used

    const second = ledger.tryReserve({ poolId: "p2", capacity: 1, ttlMs: 100 });
    expect(second.ok).toBe(true);
    if (second.ok) ledger.release(second.reservationId);
    expect(ledger.tryReserve({ poolId: "p2", capacity: 1 }).ok).toBe(true);

    const expiring = ledger.tryReserve({ poolId: "p3", capacity: 1, ttlMs: 100 });
    expect(expiring.ok).toBe(true);
    now += 101;
    expect(ledger.tryReserve({ poolId: "p3", capacity: 1 }).ok).toBe(true); // reaped on operation
    expect(ledger.snapshot("p3").pools[0]!.expiredCount).toBeGreaterThanOrEqual(1);
  });

  it("withReservation commits on success and releases on throw; used baseline is respected", async () => {
    const ledger = new BudgetReservationLedger({ now: () => Date.parse(T0) });
    const okRun = await ledger.withReservation({ poolId: "w", capacity: 1 }, async () => "done");
    expect(okRun).toMatchObject({ granted: true, value: "done" });
    expect(ledger.snapshot("w").pools[0]!.committed).toBe(1);
    await expect(ledger.withReservation({ poolId: "w", capacity: 2, used: 1 }, async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    expect(ledger.activeUnits("w")).toBe(0);
  });

  it("gateway concurrency with a shared ledger: 20 simultaneous budget-1 calls → one handler call only", async () => {
    const env = makeEnv();
    const id = registerCap(env, "w2b.budget.race");
    const cfg = env.registry.configureCapabilityOwner({
      capabilityId: id, enabled: true, allowAuto: true, allowedScopes: ["global:read"],
      budget: { maxCallsPerWindow: 1, windowSeconds: 60 }, now: env.clock.now(),
    });
    if (!cfg.ok) throw new Error("budget configure failed");
    const ledger = new BudgetReservationLedger({ now: () => env.clock.ms() });
    const handler = vi.fn(async () => { await new Promise((r) => setTimeout(r, 15)); return safeOutput(); });
    const gateway = makeGateway(env, { [id]: handler }, ledger);
    const results = await Promise.all(Array.from({ length: 20 }, () => gateway.execute(id, { scope: "global:read" })));
    expect(results.filter((r) => r.ok && r.data.outcome === "executed")).toHaveLength(1);
    expect(results.filter((r) => !r.ok && r.code === "CAPABILITY_BUDGET_EXCEEDED").length).toBe(19);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("two gateways sharing a ledger cannot both take the last seat (the old per-instance map could)", async () => {
    const env = makeEnv();
    const id = registerCap(env, "w2b.budget.shared");
    const cfg = env.registry.configureCapabilityOwner({
      capabilityId: id, enabled: true, allowAuto: true, allowedScopes: ["global:read"],
      budget: { maxCallsPerWindow: 1, windowSeconds: 60 }, now: env.clock.now(),
    });
    if (!cfg.ok) throw new Error("budget configure failed");
    const sharedLedger = new BudgetReservationLedger({ now: () => env.clock.ms() });
    const handler = vi.fn(async () => { await new Promise((r) => setTimeout(r, 15)); return safeOutput(); });
    const g1 = makeGateway(env, { [id]: handler }, sharedLedger);
    const g2 = makeGateway(env, { [id]: handler }, sharedLedger);
    const [a, b] = await Promise.all([
      g1.execute(id, { scope: "global:read" }),
      g2.execute(id, { scope: "global:read" }),
    ]);
    expect([a, b].filter((r) => r.ok && r.data.outcome === "executed")).toHaveLength(1);
    expect(handler).toHaveBeenCalledTimes(1);
  });
});

describe("W2-B K4 — capability describer and human-language parameter summary", () => {
  it("builds a readable catalog and filters internal/dangerous executor tools", async () => {
    const schemas = [
      {
        name: "read_project", title: "查看项目", description: "读取项目基本信息",
        readOnly: true,
        inputSchema: {
          type: "object",
          properties: {
            projectId: { type: "string", title: "项目编号", description: "要查看的项目编号" },
            limit: { type: "number", description: "最多返回几条" },
          },
          required: ["projectId"],
        },
      },
      { name: "internal_eval", description: "内部评测", executor: true },
      { name: "shell_exec", description: "执行命令", dangerous: true },
      { name: "secret_admin_tool", title: "管理工具", description: "内部管理", tags: ["internal"] },
    ];
    const view = buildCapabilityCatalog(schemas as never, T0);
    expect(view.items.map((item) => item.toolName)).toEqual(["read_project"]);
    expect(view.filteredCount).toBe(3);
    expect(view.items[0]).toMatchObject({ nameZh: "查看项目", purposeZh: "读取项目基本信息", riskLevel: "L0" });
    expect(view.items[0]!.parameterSummary.total).toBe(2);
    expect(view.items[0]!.parameterSummary.requiredCount).toBe(1);
    expect(view.items[0]!.parameterSummary.entries[0]).toMatchObject({
      name: "projectId", labelZh: "项目编号", typeZh: "文字", required: true, descriptionZh: "要查看的项目编号",
    });

    const describer = new CapabilityDescriber({ listToolSchemas: () => schemas as never, now: () => T0 });
    const listed = await describer.listCapabilities();
    expect(listed.generatedAt).toBe(T0);
    expect(listed.items).toHaveLength(1);
    expect(toolFilterReason(schemas[1] as never)).toBe("executor");
    expect(toolFilterReason(schemas[2] as never)).toBe("dangerous");
    expect(toolFilterReason(schemas[3] as never)).toBe("internal_tag");

    const summary = describeParameters(schemas[0]!.inputSchema);
    expect(summary.text).toContain("共 2 个参数");
    expect(summary.optionalCount).toBe(1);
    expect(summary.entries[1]).toMatchObject({ name: "limit", typeZh: "数字", required: false });
    expect(describeParameters(undefined).total).toBe(0);
  });

  it("GET capability routes require owner, list the catalog and expose the parameter summary", async () => {
    const describer = new CapabilityDescriber({
      listToolSchemas: () => [{ name: "read_project", title: "查看项目", description: "读取项目基本信息" }],
      now: () => T0,
    });
    const router = createW24CapabilityRouter({ describer, budgetReservations: new BudgetReservationLedger() });
    const denied = await router({ method: "GET", path: "/superfish/api/v3/w24-capabilities/catalog", isOwner: false });
    expect(denied.status).toBe(403);
    expect(denied.body.error?.code).toBe("OWNER_REQUIRED");

    const list = await router({ method: "GET", path: "/superfish/api/v3/w24-capabilities/catalog", isOwner: true });
    expect(list.status).toBe(200);
    expect((list.body.data as { items: unknown[] }).items).toHaveLength(1);

    const detail = await router({
      method: "GET",
      path: `/superfish/api/v3/w24-capabilities/catalog/${encodeURIComponent("host_tool:read_project")}/parameters`,
      isOwner: true,
    });
    expect(detail.status).toBe(200);
    expect((detail.body.data as { parameterSummary: { total: number } }).parameterSummary.total).toBe(0);

    const snapshot = await router({ method: "GET", path: "/superfish/api/v3/w24-capabilities/budget-reservations", isOwner: true });
    expect(snapshot.status).toBe(200);
    expect((snapshot.body.data as { pools: unknown[] }).pools).toEqual([]);
  });
});
