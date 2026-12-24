/**
 * SuperFish 3.0 Stage A — REV-FIX C: ticket-pump quick-restart convergence & AI queue
 * attempt-generation write-back fencing regressions.
 *
 * C1 (N-01/N-02):
 *  - a `running` command left behind by the previous runtime (restarted after <60s) must not
 *    stay `running` forever: the new runtime snapshots it at boot and its periodic tick
 *    converges exactly that snapshotted row to `failed / EXECUTOR_LOST_UNCERTAIN` after the
 *    stale threshold.
 *  - a command claimed AFTER this runtime's boot snapshot must NEVER be aged out mid-flight
 *    (no whole-table time scan in the 2s tick): 120s+ still stays `running`.
 *
 * C2 (Astra 02 §1c):
 *  - a stale claim generation's late complete/park write-back must not overwrite the task row
 *    that a newer worker now owns (`attempts` advanced); the current generation still lands.
 *  - the worker's built-in judge completion path passes the claimed `attempts` explicitly.
 *
 * All databases live in fresh os.tmpdir() mkdtemp dirs and are removed on cleanup.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ApprovalTicketStore } from "../src/storage/approval-ticket-store.ts";
import { createCompanionCapabilityTicketExecutionRuntime } from "../src/host/index.ts";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import type { SqlDatabase } from "../src/storage/sqlite-engine.ts";
import { SuperfishEngine } from "../src/domain/engine.ts";
import { EffectsOutbox } from "../src/app/effects-outbox.ts";
import { AiTaskWorker, type DshLlmRuntimeLike } from "../src/app/ai-task-worker.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) {
    try {
      cleanups.pop()!();
    } catch {
      /* best-effort cleanup */
    }
  }
});

function tempDir(tag: string): string {
  const dir = mkdtempSync(join(tmpdir(), `sf-rev-queue-lease-${tag}-`));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 60 }));
  return dir;
}

function openStorage(tag: string): SqliteStorage {
  const dir = tempDir(tag);
  const storage = SqliteStorage.open({ dataDir: dir, lock: false, memoryAccessRetention: false });
  cleanups.push(() => storage.close());
  return storage;
}

// ── C1: ticket execution command pump quick-restart convergence ─────────────

const T0_MS = Date.parse("2026-12-24T00:00:00.000Z");
const at = (ms: number): string => new Date(T0_MS + ms).toISOString();

function seedConsumedCommand(store: ApprovalTicketStore, nowIso: string, tag: string): string {
  const ticket = store.createPendingTicket({
    ownerId: "owner-rev-c1",
    sessionId: "sess-rev-c1",
    agentId: "agent-rev-c1",
    callId: `call-rev-c1-${tag}`,
    capabilityId: "cap-rev-c1",
    args: {},
    summaryZh: "C1 regression probe",
    riskClass: "read",
    requestedAt: nowIso,
    ttlMs: 3_600_000,
  });
  const out = store.runInImmediateTx(() =>
    store.consumeTicketAndEnqueueCommandTx({
      ticketId: ticket.id,
      humanActorId: "human-owner-rev-c1",
      nowIso,
    }),
  );
  return out.command.commandId;
}

function ticketRuntime(db: SqlDatabase, now: () => string) {
  return createCompanionCapabilityTicketExecutionRuntime({
    db,
    registryStore: {} as never,
    gateway: { executeTicketAuthorized: async () => ({ ok: false, code: "C1_PROBE_STUB" }) } as never,
    now,
  });
}

describe("C1 ticket execution command quick-restart convergence (legacyRunningAtBoot)", () => {
  it("N-02: a running command from the previous runtime converges to failed after a <60s restart", async () => {
    const storage = openStorage("c1-quick");
    const db = storage.controlDb;
    let nowValue = at(0);

    // Previous runtime: claimed at T0, then crashed (row left running, updated_at = T0).
    const oldStore = new ApprovalTicketStore(db, { now: () => nowValue });
    const commandId = seedConsumedCommand(oldStore, at(0), "quick");
    expect(oldStore.claimNextQueuedCommand(at(0))?.commandId).toBe(commandId);
    expect(oldStore.getCommand(commandId)?.state).toBe("running");

    // New runtime boots at T0+10s: the old one-shot reconcile sees a too-young row -> 0.
    nowValue = at(10_000);
    expect(oldStore.reconcileStaleRunningCommands(nowValue)).toBe(0);
    const runtime = ticketRuntime(db, () => nowValue);
    await runtime.startup();
    expect(runtime.ticketStore.getCommand(commandId)?.state).toBe("running");

    // Below the threshold the boot snapshot still must not fire.
    nowValue = at(59_999);
    await runtime.tick();
    expect(runtime.ticketStore.getCommand(commandId)?.state).toBe("running");

    // Cross the threshold: the periodic tick converges the snapshotted legacy row.
    nowValue = at(70_000);
    await runtime.tick();
    const after = runtime.ticketStore.getCommand(commandId);
    expect(after?.state).toBe("failed");
    expect(after?.errorCode).toBe("EXECUTOR_LOST_UNCERTAIN");
    expect(after?.resultSummaryJson).toBeNull();
    expect(after?.updatedAt).toBe(nowValue);
    runtime.dispose();
  });

  it("N-01: a command claimed after this runtime's boot snapshot is NEVER aged out (120s in-flight stays running)", async () => {
    const storage = openStorage("c1-fresh");
    const db = storage.controlDb;
    let nowValue = at(0);

    const runtime = ticketRuntime(db, () => nowValue);
    await runtime.startup(); // snapshot is taken here (empty at this instant)

    const commandId = seedConsumedCommand(runtime.ticketStore, at(0), "fresh");
    expect(runtime.ticketStore.claimNextQueuedCommand(at(0))?.commandId).toBe(commandId);
    expect(runtime.ticketStore.getCommand(commandId)?.state).toBe("running");

    // The same runtime's 2s tick keeps running for 120s and beyond: the live claim is untouched.
    nowValue = at(120_000);
    for (let i = 0; i < 5; i += 1) await runtime.tick();
    let row = runtime.ticketStore.getCommand(commandId);
    expect(row?.state).toBe("running");
    expect(row?.attemptCount).toBe(1);

    nowValue = at(300_000);
    await runtime.tick();
    row = runtime.ticketStore.getCommand(commandId);
    expect(row?.state).toBe("running");
    runtime.dispose();
  });
});

// ── C2: AI task queue attempt-generation fencing ─────────────────────────────

interface QueueEnv {
  readonly storage: SqliteStorage;
  readonly db: SqlDatabase;
  readonly engine: SuperfishEngine;
  readonly outbox: EffectsOutbox;
}

function bootQueue(tag: string): QueueEnv {
  const storage = openStorage(tag);
  const engine = new SuperfishEngine(storage);
  const outbox = new EffectsOutbox();
  return { storage, db: storage.controlDb, engine, outbox };
}

function enqueueJudge(q: QueueEnv, summary: string): string {
  const res = q.engine.enqueueAiTask({ kind: "judge", scope: "global", payload: { summary }, estimateUnits: 1 });
  expect(res.ok).toBe(true);
  if (!res.ok) throw new Error("enqueueAiTask failed");
  return res.data.taskId;
}

function taskRow(db: SqlDatabase, taskId: string): Record<string, unknown> {
  const row = db.prepare("SELECT * FROM sf_ai_tasks WHERE task_id = ?").get(taskId) as Record<string, unknown> | undefined;
  if (!row) throw new Error(`sf_ai_tasks row not found: ${taskId}`);
  return row;
}

function attemptsOf(task: unknown): number {
  return Number((task as { attempts?: unknown }).attempts);
}

function createConstantLlm(text: string): { llm: DshLlmRuntimeLike; requests: unknown[]; defaultModel: { currentSelection(): { provider: string; model: string } } } {
  const requests: unknown[] = [];
  const llm = {
    stream(req: unknown): AsyncIterable<unknown> {
      requests.push(req);
      return (async function* gen() {
        yield { type: "text-delta", delta: text };
        yield { type: "finish", reason: { kind: "stop" } };
      })();
    },
  } as unknown as DshLlmRuntimeLike;
  return { llm, requests, defaultModel: { currentSelection: () => ({ provider: "mock-provider", model: "mock-model-v1" }) } };
}

type FenceStore = {
  completeAiTask: (taskId: string, actualUnits: number, result: Record<string, unknown>, expectedAttempts?: number) => { applied: boolean; code: string | null };
  parkAiTask: (taskId: string, reasonCode: string, detail: Record<string, unknown>, expectedAttempts?: number) => { applied: boolean; code: string | null };
};

describe("C2 AI task queue attempt-generation (attempts) write-back fencing", () => {
  it("store API: stale expectedAttempts cannot overwrite the re-claimed row; the current generation still lands", () => {
    const q = bootQueue("c2-store");
    const taskId = enqueueJudge(q, "C2 store probe");

    // worker1 claims at attempts=0 (the leased view exposes the claim generation).
    const lease1 = q.engine.leaseNextAiTask();
    expect(lease1.ok).toBe(true);
    const leased1 = lease1.ok ? lease1.data.leased : null;
    expect(leased1?.taskId).toBe(taskId);
    expect(attemptsOf(leased1)).toBe(0);

    // Lease expires -> recovery re-queues and bumps attempts to 1 -> worker2 re-claims.
    q.db
      .prepare("UPDATE sf_ai_tasks SET lease_expires_at = ? WHERE task_id = ?")
      .run(new Date(Date.now() - 5_000).toISOString(), taskId);
    const worker = new AiTaskWorker({ engine: q.engine, llm: null, outbox: q.outbox });
    const rec = worker.recoverExpiredLeases();
    expect(rec.reclaimed).toBe(1);
    worker.dispose();

    const lease2 = q.engine.leaseNextAiTask();
    expect(lease2.ok).toBe(true);
    const leased2 = lease2.ok ? lease2.data.leased : null;
    expect(leased2?.taskId).toBe(taskId);
    expect(attemptsOf(leased2)).toBe(1);

    const store = q.storage as unknown as FenceStore;

    // worker1 is late: its attempts=0 completion matches 0 rows and must not change worker2's row.
    const staleComplete = store.completeAiTask(taskId, 1, { action: "STALE_WORKER1" }, 0);
    expect(staleComplete.applied).toBe(false);
    expect(staleComplete.code).toBe("AI_TASK_CLAIM_STALE");
    let row = taskRow(q.db, taskId);
    expect(row.status).toBe("running");
    expect(Number(row.attempts)).toBe(1);
    expect(String(row.result_json)).not.toContain("STALE_WORKER1");

    // worker1 is late again: its stale park also matches 0 rows and adds no sf_ai_pending row.
    const stalePark = store.parkAiTask(taskId, "stale_probe", { from: "worker1" }, 0);
    expect(stalePark.applied).toBe(false);
    expect(stalePark.code).toBe("AI_TASK_CLAIM_STALE");
    const pendingCount = Number(
      (q.db.prepare("SELECT COUNT(*) AS n FROM sf_ai_pending WHERE task_id = ?").get(taskId) as { n: number }).n,
    );
    expect(pendingCount).toBe(0);
    row = taskRow(q.db, taskId);
    expect(row.status).toBe("running");
    expect(Number(row.attempts)).toBe(1);

    // worker2's own write-back carries attempts=1 and lands.
    const goodComplete = store.completeAiTask(taskId, 1, { action: "GOOD_WORKER2" }, 1);
    expect(goodComplete.applied).toBe(true);
    expect(goodComplete.code).toBeNull();
    row = taskRow(q.db, taskId);
    expect(row.status).toBe("done");
    expect(JSON.parse(String(row.result_json))).toEqual({ action: "GOOD_WORKER2" });
  });

  it("worker built-in judge path: worker1's late completion is fenced (row stays worker2 running); worker2's succeeds", async () => {
    const q = bootQueue("c2-worker");
    const taskId = enqueueJudge(q, "C2 worker path probe");
    const mock = createConstantLlm(JSON.stringify({ action: "NONE", rationale: "no candidate" }));

    // worker1 leases (attempts=0), then its lease expires and maintenance re-queues it (attempts=1).
    const lease1 = q.engine.leaseNextAiTask();
    expect(lease1.ok).toBe(true);
    const task1 = lease1.ok ? lease1.data.leased : null;
    if (!task1) throw new Error("lease1 missing");
    expect(attemptsOf(task1)).toBe(0);

    q.db
      .prepare("UPDATE sf_ai_tasks SET lease_expires_at = ? WHERE task_id = ?")
      .run(new Date(Date.now() - 5_000).toISOString(), taskId);
    const worker = new AiTaskWorker({
      engine: q.engine,
      llm: mock.llm,
      outbox: q.outbox,
      agentDefaultModel: mock.defaultModel,
    });
    cleanups.push(() => worker.dispose());
    expect(worker.recoverExpiredLeases().reclaimed).toBe(1);

    const lease2 = q.engine.leaseNextAiTask();
    expect(lease2.ok).toBe(true);
    const task2 = lease2.ok ? lease2.data.leased : null;
    if (!task2) throw new Error("lease2 missing");
    expect(attemptsOf(task2)).toBe(1);

    // worker1 (stale, attempts=0) finishes late through the real built-in judge completion path.
    const execute = (worker as unknown as { executeLeasedTask(t: unknown): Promise<{ status: string }> }).executeLeasedTask.bind(worker);
    const staleOutcome = await execute(task1);
    expect(staleOutcome.status).toBe("done");

    let row = taskRow(q.db, taskId);
    // The new slot's row must be intact: still worker2's running lease at attempts=1.
    expect(row.status).toBe("running");
    expect(Number(row.attempts)).toBe(1);
    expect(String(row.result_json)).not.toContain("NONE");

    // worker2's own completion carries attempts=1 and succeeds.
    const goodOutcome = await execute(task2);
    expect(goodOutcome.status).toBe("done");
    row = taskRow(q.db, taskId);
    expect(row.status).toBe("done");
    expect(JSON.parse(String(row.result_json))).toMatchObject({ action: "NONE" });
    expect(mock.requests.length).toBe(2);
  });

  it("backward compatibility: store completeAiTask without expectedAttempts keeps the old unconditional behavior", () => {
    const q = bootQueue("c2-compat");
    const taskId = enqueueJudge(q, "C2 compat probe");
    const lease = q.engine.leaseNextAiTask();
    expect(lease.ok).toBe(true);

    // Old callers (no expectedAttempts) still complete like before — legacy test compatibility.
    q.engine.completeAiTask(taskId, 1, { action: "LEGACY_CALL" });
    expect(taskRow(q.db, taskId).status).toBe("done");
  });
});
