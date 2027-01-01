import { afterEach, describe, expect, it } from "vitest";
import { realpathSync } from "node:fs";
import { createDirectoryGrants, resolveIngestDirectory } from "../../src/app/onboarding/ingest-directory.ts";
import { MemoryIntakeService } from "../../src/app/onboarding/memory-intake/memory-intake-service.ts";
import type { MemoryIntakeModelPort, MemoryIntakeModelRequest, MemoryIntakeModelResult, MemoryIntakeRunStatus } from "../../src/app/onboarding/memory-intake/index.ts";
import {
  createOnboardingPhase1MemoryRoute,
  disposeOnboardingPhase1MemoryServices,
  getOrCreateOnboardingPhase1DirectoryGrants,
} from "../../src/host/routes/onboarding-phase1-memory.ts";
import { SqliteStorage } from "../../src/storage/sqlite-storage.ts";
import { SuperfishEngine } from "../../src/domain/engine.ts";
import { callRoute, createFixture, dataOf, runCleanups } from "../onboarding-memory-intake/helpers.ts";

afterEach(() => runCleanups());

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const ARTICLE = "# 装修总则\n\n先确定预算与工期，再谈风格和材料，水电验收合格后才能封槽。\n";

interface PendingCall {
  readonly request: MemoryIntakeModelRequest;
  resolve(value: MemoryIntakeModelResult): void;
}

function pendingPort(calls: PendingCall[]): MemoryIntakeModelPort {
  return {
    label: "fake/hmr-model",
    classify(request: MemoryIntakeModelRequest): Promise<MemoryIntakeModelResult> {
      return new Promise((resolve) => { calls.push({ request, resolve }); });
    },
  };
}

function serviceRegistry(): WeakMap<object, Map<ReadonlyMap<string, string>, MemoryIntakeService>> {
  return (globalThis as unknown as Record<symbol, WeakMap<object, Map<ReadonlyMap<string, string>, MemoryIntakeService>>>)[
    Symbol.for("superfish.onboarding.phase1.memory.services.v1")
  ];
}

describe("N3 HMR keeps one grant/service/scheduler and host dispose aborts active work", () => {
  it("reuses the first grants object and live service across two applies with fresh handles", async () => {
    const f = createFixture({ files: { "a.md": ARTICLE }, autoStart: false });
    const calls: PendingCall[] = [];
    const port = pendingPort(calls);
    const freshGrants = createDirectoryGrants();
    const handler1 = createOnboardingPhase1MemoryRoute({ directoryGrants: f.grants, autoStart: true, pollMs: 5, modelPort: port });
    const handler2 = createOnboardingPhase1MemoryRoute({ directoryGrants: freshGrants, autoStart: true, pollMs: 5, modelPort: port });
    try {
      const started = await callRoute({ ...f, handler: handler1 }, "POST", "/onboarding/phase1/memory/runs/start", {
        directoryName: f.handle, allowAiAnalysis: true, clientRequestId: "hmr-fresh-grants",
      });
      expect(started.status).toBe(200);
      const runId = dataOf<MemoryIntakeRunStatus>(started).runId;
      for (let i = 0; i < 100 && calls.length === 0; i++) await sleep(5);
      expect(calls).toHaveLength(1);
      const firstService = serviceRegistry().get(f.storage.controlDb)?.get(f.grants.handles);
      expect(firstService).toBeDefined();

      const latest = await callRoute({ ...f, handler: handler2 }, "GET", "/onboarding/phase1/memory/runs/latest");
      expect(dataOf<MemoryIntakeRunStatus | null>(latest)?.runId).toBe(runId);
      const shared = getOrCreateOnboardingPhase1DirectoryGrants(f.storage.controlDb, freshGrants);
      expect(shared).toBe(f.grants);
      expect(shared.handles).toBe(f.grants.handles);
      const byHandles = serviceRegistry().get(f.storage.controlDb);
      expect(byHandles?.size).toBe(1);
      expect(byHandles?.get(shared.handles)).toBe(firstService);
      await sleep(80);
      expect(calls).toHaveLength(1);

      calls[0]!.resolve({ ok: true, summary: "HMR 单实例摘要", tags: [], relations: [], usageTokens: 10 });
      for (let i = 0; i < 100; i++) {
        const status = dataOf<MemoryIntakeRunStatus>(await callRoute({ ...f, handler: handler2 }, "GET", `/onboarding/phase1/memory/runs/status?runId=${encodeURIComponent(runId)}`));
        if (status.status === "ready_for_confirm") break;
        await sleep(5);
      }
      expect(calls).toHaveLength(1);
    } finally {
      for (const call of calls) call.resolve({ ok: false, error: "cleanup" });
      disposeOnboardingPhase1MemoryServices(f.storage.controlDb);
    }
  });

  it("dispose cancels scheduler state and aborts the in-flight model signal", async () => {
    const f = createFixture({ files: { "a.md": ARTICLE }, autoStart: false });
    const calls: PendingCall[] = [];
    const handler = createOnboardingPhase1MemoryRoute({ directoryGrants: f.grants, autoStart: true, pollMs: 5, modelPort: pendingPort(calls) });
    try {
      const started = await callRoute({ ...f, handler }, "POST", "/onboarding/phase1/memory/runs/start", {
        directoryName: f.handle, allowAiAnalysis: true, clientRequestId: "hmr-dispose",
      });
      expect(started.status).toBe(200);
      for (let i = 0; i < 100 && calls.length === 0; i++) await sleep(5);
      expect(calls).toHaveLength(1);
      const service = serviceRegistry().get(f.storage.controlDb)?.get(f.grants.handles);
      expect(service).toBeDefined();

      disposeOnboardingPhase1MemoryServices(f.storage.controlDb);
      expect(calls[0]!.request.signal.aborted).toBe(true);
      const internals = service as unknown as { disposed: boolean; timers: Map<string, unknown> };
      expect(internals.disposed).toBe(true);
      expect(internals.timers.size).toBe(0);
      expect(serviceRegistry().get(f.storage.controlDb)).toBeUndefined();
    } finally {
      for (const call of calls) call.resolve({ ok: false, error: "cleanup" });
      disposeOnboardingPhase1MemoryServices(f.storage.controlDb);
    }
  });
});

describe("P2-A full bootRuntime rebuild keeps native directory grants by dataDir", () => {
  it("keeps the same run and authorized native handles across a new controlDb and fresh empty grants", async () => {
    const f = createFixture({ files: { "a.md": ARTICLE }, autoStart: false });
    const handler1 = createOnboardingPhase1MemoryRoute({ directoryGrants: f.grants, autoStart: false, pollMs: 5, modelPort: null });
    const started = await callRoute({ ...f, handler: handler1 }, "POST", "/onboarding/phase1/memory/runs/start", {
      directoryName: f.handle, allowAiAnalysis: false, clientRequestId: "hmr-full-boot",
    });
    expect(started.status).toBe(200);
    const startedStatus = dataOf<MemoryIntakeRunStatus>(started);
    const runId = startedStatus.runId;
    expect(startedStatus.directoryValid).toBe(true);
    expect(startedStatus.status).toBe("running");
    const oldControlDb = f.storage.controlDb;

    // Simulate full Cordis HMR teardown: stop old services, close old SQLite (releases dir lock).
    disposeOnboardingPhase1MemoryServices(oldControlDb, f.dataDir);
    f.storage.close();

    // New bootRuntime: same dataDir, brand-new SqliteStorage (new controlDb object) + new empty grants.
    const storage2 = SqliteStorage.open({ dataDir: f.dataDir, memoryAccessRetention: false });
    const engine2 = new SuperfishEngine(storage2);
    const freshGrants = createDirectoryGrants();
    expect(freshGrants.handles.size).toBe(0);
    const handler2 = createOnboardingPhase1MemoryRoute({ autoStart: false, pollMs: 5, modelPort: null });
    const runtime2 = {
      ...f,
      storage: storage2,
      engine: engine2,
      grants: freshGrants,
      handler: handler2,
      deps: { ...f.deps, engine: engine2, controlDb: storage2.controlDb, memoryDb: storage2.memoryDb, directoryGrants: freshGrants },
    };
    try {
      expect(Object.is(storage2.controlDb, oldControlDb)).toBe(false);
      const latest = await callRoute(runtime2, "GET", "/onboarding/phase1/memory/runs/latest");
      expect(latest.status).toBe(200);
      expect(dataOf<MemoryIntakeRunStatus | null>(latest)?.runId).toBe(runId);

      const statusRes = await callRoute(runtime2, "GET", `/onboarding/phase1/memory/runs/status?runId=${encodeURIComponent(runId)}`);
      expect(statusRes.status).toBe(200);
      const status = dataOf<MemoryIntakeRunStatus>(statusRes);
      expect(status.runId).toBe(runId);
      expect(status.directoryValid).toBe(true);
      expect(status.status).toBe("running");

      const canonical = getOrCreateOnboardingPhase1DirectoryGrants(storage2.controlDb, freshGrants, f.dataDir);
      expect(canonical).toBe(f.grants);
      expect(canonical.handles).toBe(f.grants.handles);
      expect(canonical.handles.has(f.handle)).toBe(true);
      expect(resolveIngestDirectory(f.dataDir, f.handle, canonical.handles, false)).toBe(realpathSync(f.root));
      const service2 = serviceRegistry().get(storage2.controlDb)?.get(canonical.handles);
      expect(service2).toBeDefined();
      const serviceHandles = (service2 as unknown as { handles: ReadonlyMap<string, string> }).handles;
      expect(resolveIngestDirectory(f.dataDir, f.handle, serviceHandles, false)).toBe(realpathSync(f.root));
    } finally {
      disposeOnboardingPhase1MemoryServices(storage2.controlDb, f.dataDir);
      try { storage2.close(); } catch { /* ignore */ }
    }
  });

  it("isolates canonical grants by dataDir so two fixtures never share handles", () => {
    const f1 = createFixture({ files: { "a.md": ARTICLE }, autoStart: false });
    const f2 = createFixture({ files: { "b.md": ARTICLE }, autoStart: false });
    expect(f1.dataDir).not.toBe(f2.dataDir);
    expect(getOrCreateOnboardingPhase1DirectoryGrants(f1.storage.controlDb, f1.grants, f1.dataDir)).toBe(f1.grants);
    expect(getOrCreateOnboardingPhase1DirectoryGrants(f2.storage.controlDb, f2.grants, f2.dataDir)).toBe(f2.grants);
    expect(getOrCreateOnboardingPhase1DirectoryGrants(f1.storage.controlDb, createDirectoryGrants(), f1.dataDir)).toBe(f1.grants);
    expect(getOrCreateOnboardingPhase1DirectoryGrants(f2.storage.controlDb, createDirectoryGrants(), f2.dataDir)).toBe(f2.grants);
    expect(f2.grants.handles.has(f1.handle)).toBe(false);
    expect(f1.grants.handles.has(f2.handle)).toBe(false);
    expect(() => resolveIngestDirectory(f2.dataDir, f1.handle, f2.grants.handles, false)).toThrow();
  });
});

describe("P2-A lost directory authorization pauses with preserved progress and is resumable", () => {
  it("moves a running run to paused (not irreversibly failed) when freshly restarted handles are empty", async () => {
    const f = createFixture({
      files: { "a.md": ARTICLE, "b.md": "# 预算清单\n\n水电改造和木工分别报价，验收后再付款。\n" },
      autoStart: false,
      model: null,
    });
    const first = new MemoryIntakeService({
      controlDb: f.storage.controlDb,
      memoryDb: f.storage.memoryDb,
      dataDir: f.dataDir,
      engine: f.engine,
      directoryHandles: f.grants.handles,
      modelPort: null,
      autoStart: false,
    });
    const started = await first.startRun({ directoryName: f.handle, allowAiAnalysis: false, clientRequestId: "lost-grant-paused" });
    expect(started.status).toBe("running");
    expect(started.progress.total).toBe(2);
    expect(await first.processNextSlice(started.runId)).toBe(true);
    const progressed = first.getStatus(started.runId);
    expect(progressed.status).toBe("running");
    expect(progressed.progress.processed).toBe(1);
    first.dispose();

    // Simulated process restart: a fresh service whose native handle table is empty.
    const restarted = new MemoryIntakeService({
      controlDb: f.storage.controlDb,
      memoryDb: f.storage.memoryDb,
      dataDir: f.dataDir,
      engine: f.engine,
      directoryHandles: new Map<string, string>(),
      modelPort: null,
      autoStart: false,
    });
    expect(await restarted.processNextSlice(started.runId)).toBe(false);
    const row = f.storage.controlDb.prepare("SELECT status, stage_label, slices_json FROM sf_ingest_runs WHERE run_id = ?").get(started.runId) as {
      status?: string; stage_label?: string; slices_json?: string;
    };
    expect(row.status).toBe("paused");
    expect(row.stage_label).toBe("资料夹授权已失效，进度已保留，重新授权后可继续");
    const slices = JSON.parse(String(row.slices_json)) as Array<{ processed?: boolean }>;
    expect(slices).toHaveLength(2);
    expect(slices[0]?.processed).toBe(true);
    expect(slices[1]?.processed).toBe(false);
    const status = restarted.getStatus(started.runId);
    expect(status.status).toBe("paused");
    expect(status.directoryValid).toBe(false);
    expect(status.stageLabel).toContain("资料夹授权已失效");
    expect(status.errors.some((e) => e.message === "资料夹授权已失效，进度已保留，重新授权后可继续")).toBe(true);
    expect(status.progress.processed).toBe(1);
    restarted.dispose();

    // Re-authorization lets resume continue from the preserved cursor without losing slice 1.
    const reauthorized = new MemoryIntakeService({
      controlDb: f.storage.controlDb,
      memoryDb: f.storage.memoryDb,
      dataDir: f.dataDir,
      engine: f.engine,
      directoryHandles: f.grants.handles,
      modelPort: null,
      autoStart: false,
    });
    expect(reauthorized.resume(started.runId).status).toBe("running");
    expect(await reauthorized.processNextSlice(started.runId)).toBe(true);
    const done = reauthorized.getStatus(started.runId);
    expect(done.status).toBe("ready_for_confirm");
    expect(done.progress.processed).toBe(2);
    expect(done.directoryValid).toBe(true);
    reauthorized.dispose();
  });
});
