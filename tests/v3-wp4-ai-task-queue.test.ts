/**
 * SuperFish 3.0 Stage A — P0-11 / SEC-T10 WP4 worker & queue safety regressions.
 * File: tests/v3-wp4-ai-task-queue.test.ts
 *
 * Isolation & safety:
 *  - Every DB lives in a fresh `os.tmpdir()` mkdtemp directory and is removed on cleanup.
 *  - Never opens or touches any real profile / `.dsh-data` directory.
 *  - No network model calls: every LLM interaction goes through an in-memory mock `ctx.llm.stream`.
 */
import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import http from "node:http";
import type { AddressInfo } from "node:net";

import {
  AiTaskWorker,
  parseAdmissionJudgeVerdict,
  type AiTaskHandler,
  type DshLlmGenerateOptions,
  type DshLlmRuntimeLike,
  type DshLlmStreamChunk,
} from "../src/app/ai-task-worker.ts";
import * as workerModule from "../src/app/ai-task-worker.ts";
import { extractJsonObject } from "../src/app/llm-runtime-helper.ts";
import { EffectsOutbox } from "../src/app/effects-outbox.ts";
import { SuperfishEngine } from "../src/domain/engine.ts";
import { nextId, nowIso } from "../src/domain/ids.ts";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine.ts";
import { tryHandleEvolutionAnalysisRoutes } from "../src/host/routes/evolution-analysis-routes.ts";
import {
  createRouteContext,
  envelope,
  sendJson,
  type PanelRouteDeps,
} from "../src/host/route-helpers.ts";

const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));
const DRAFT_PATH = join(REPO_ROOT, "migration-handoff", "wp4-ai", "0001_ai_tasks_attempts_lease.sql.draft");
const CONTROL_MIGRATIONS_DIR = join(REPO_ROOT, "src", "storage", "migrations", "control");
const HTTP_PREFIX = "/superfish/api";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    try {
      await cleanups.pop()!();
    } catch {
      /* best-effort cleanup */
    }
  }
});

function tempDir(tag: string): string {
  const dir = mkdtempSync(join(tmpdir(), `sf-wp4-queue-${tag}-`));
  cleanups.push(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 60 });
  });
  return dir;
}

function applyQueueDraftSql(db: SqlDatabase | DatabaseSync): void {
  // Post-promotion: the formal 0049_v64_ai_tasks_attempts_lease.sql is applied by
  // ensureMigrations, so the handoff draft is gone and must not be exec'd again.
  if (!existsSync(DRAFT_PATH)) return;
  const sql = readFileSync(DRAFT_PATH, "utf8");
  db.exec(sql);
}

interface BootedQueue {
  readonly dir: string;
  readonly storage: SqliteStorage;
  readonly engine: SuperfishEngine;
  readonly controlDb: SqlDatabase;
  readonly outbox: EffectsOutbox;
}

function bootQueue(options?: { readonly applyDraft?: boolean }): BootedQueue {
  const dir = tempDir("engine");
  const storage = SqliteStorage.open({ dataDir: dir, lock: false, memoryAccessRetention: false });
  cleanups.push(() => storage.close());
  if (options?.applyDraft !== false) {
    applyQueueDraftSql(storage.controlDb);
  }
  const engine = new SuperfishEngine(storage);
  const outbox = new EffectsOutbox();
  return { dir, storage, engine, controlDb: storage.controlDb, outbox };
}

interface MockLlmHandle {
  readonly llm: DshLlmRuntimeLike;
  readonly requests: DshLlmGenerateOptions[];
  readonly defaultModel: { currentSelection(): { provider: string; model: string } };
}

/**
 * Build a mock `ctx.llm.stream` that always returns an AsyncIterable synchronously
 * (matching the DSH contract). `responder` can be async and can block on caller gates.
 */
function createMockLlm(
  responder: (req: DshLlmGenerateOptions, callIndex: number) => Promise<string> | string,
  options?: { readonly finishKind?: "stop" | "max-tokens" | "error" },
): MockLlmHandle {
  const requests: DshLlmGenerateOptions[] = [];
  let active = 0;
  const state = { maxActive: 0, calls: 0 };
  const llm: DshLlmRuntimeLike = {
    stream(req: DshLlmGenerateOptions): AsyncIterable<DshLlmStreamChunk> {
      requests.push(req);
      state.calls += 1;
      const callIndex = state.calls;
      return (async function* gen(): AsyncGenerator<DshLlmStreamChunk> {
        active += 1;
        if (active > state.maxActive) state.maxActive = active;
        try {
          const text = await responder(req, callIndex);
          yield { type: "text-delta", delta: text };
          yield { type: "finish", reason: { kind: options?.finishKind ?? "stop" } };
        } finally {
          active -= 1;
        }
      })();
    },
  };
  return {
    llm,
    requests,
    defaultModel: {
      currentSelection: () => ({ provider: "mock-provider", model: "mock-model-v1" }),
    },
  };
}

function attachConcurrencyCounters(mock: MockLlmHandle): { maxActive: () => number; currentActive: () => number } {
  // Wrap existing stream to expose exact concurrent stream count (inside active span).
  const baseStream = mock.llm.stream!.bind(mock.llm);
  let current = 0;
  let peak = 0;
  mock.llm.stream = (req: DshLlmGenerateOptions): AsyncIterable<DshLlmStreamChunk> => {
    const inner = baseStream(req);
    return (async function* counted(): AsyncGenerator<DshLlmStreamChunk> {
      current += 1;
      peak = Math.max(peak, current);
      try {
        yield* inner;
      } finally {
        current -= 1;
      }
    })();
  };
  return { maxActive: () => peak, currentActive: () => current };
}

function rowOf(db: SqlDatabase, taskId: string): Record<string, unknown> {
  const row = db.prepare("SELECT * FROM sf_ai_tasks WHERE task_id = ?").get(taskId);
  if (!row) throw new Error(`sf_ai_tasks row not found: ${taskId}`);
  return row;
}

function countTasks(db: SqlDatabase): number {
  return Number((db.prepare("SELECT count(*) AS n FROM sf_ai_tasks").get() as { n: number }).n);
}

function countOpenPending(db: SqlDatabase, taskId: string, reasonCode?: string): number {
  const sql = reasonCode
    ? "SELECT count(*) AS n FROM sf_ai_pending WHERE task_id = ? AND status = 'open' AND reason_code = ?"
    : "SELECT count(*) AS n FROM sf_ai_pending WHERE task_id = ? AND status = 'open'";
  const row = reasonCode
    ? db.prepare(sql).get(taskId, reasonCode)
    : db.prepare(sql).get(taskId);
  return Number((row as { n: number }).n);
}

function enqueueTask(
  engine: SuperfishEngine,
  kind: string,
  payload: Record<string, unknown> = {},
  estimateUnits = 1,
): string {
  const res = engine.enqueueAiTask({ kind, scope: "global", payload, estimateUnits });
  expect(res.ok, `enqueueAiTask(${kind}) should succeed in setup`).toBe(true);
  return res.data.taskId;
}

function insertRawQueuedTask(db: SqlDatabase, kind: string): string {
  const taskId = nextId("aiTask");
  const now = nowIso();
  db.prepare(
    `INSERT INTO sf_ai_tasks (task_id, kind, scope, payload_json, status, estimate_units, result_json, created_at, updated_at)
     VALUES (?, ?, 'global', '{}', 'queued', 1, '{}', ?, ?)`,
  ).run(taskId, kind, now, now);
  return taskId;
}

async function waitForCondition(cond: () => boolean, timeoutMs = 1_000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error(`waitForCondition timed out after ${timeoutMs}ms`);
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}

const JUDGE_NONE_JSON = JSON.stringify({ action: "NONE", rationale: "无需沉淀" });

interface HttpHarness {
  readonly baseUrl: string;
  readonly postEnqueue: (
    body: Record<string, unknown>,
    options?: { readonly owner?: boolean },
  ) => Promise<{ status: number; json: { ok: boolean; data?: unknown; error?: { code: string; message: string } | null } }>;
  readonly close: () => Promise<void>;
}

async function startEnqueueHttpServer(engine: SuperfishEngine, outbox: EffectsOutbox): Promise<HttpHarness> {
  const server = http.createServer((req, res) => {
    void (async () => {
      try {
        const u = new URL(req.url ?? "/", "http://127.0.0.1");
        if (!u.pathname.startsWith(HTTP_PREFIX)) {
          sendJson(res, 404, envelope(Date.now(), false, null, { code: "NOT_FOUND", message: "not found" }));
          return;
        }
        const subpath = u.pathname.slice(HTTP_PREFIX.length);
        const seg = subpath.split("/").filter(Boolean);
        const owner = req.headers["x-test-owner"] !== "0";
        const isOwner = owner;
        const peer = owner
          ? { id: "peer-owner", principal: { kind: "owner", id: "owner" } }
          : { id: "peer-viewer", principal: { kind: "user", id: "viewer-1" } };
        const deps = {
          prefix: HTTP_PREFIX,
          engine,
          ctx: {} as never,
          outbox,
        } as unknown as PanelRouteDeps;
        const rctx = createRouteContext({
          req,
          res,
          peer,
          method: req.method ?? "POST",
          subpath,
          seg,
          sp: u.searchParams,
          isOwner,
          startedMs: Date.now(),
          deps,
        });
        const handled = await tryHandleEvolutionAnalysisRoutes(rctx);
        if (!handled && !res.writableEnded) {
          sendJson(res, 404, envelope(Date.now(), false, null, { code: "NOT_FOUND", message: "not found" }));
        }
      } catch (err) {
        if (!res.writableEnded) {
          sendJson(
            res,
            500,
            envelope(Date.now(), false, null, {
              code: "TEST_ROUTE_THROW",
              message: err instanceof Error ? err.message : String(err),
            }),
          );
        }
      }
    })();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${String(port)}${HTTP_PREFIX}`;
  const close = async (): Promise<void> => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return {
    baseUrl,
    postEnqueue: async (body, options) => {
      const r = await fetch(`${baseUrl}/evolution/tasks/enqueue`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(options?.owner === false ? { "x-test-owner": "0" } : {}),
        },
        body: JSON.stringify(body),
      });
      return { status: r.status, json: (await r.json()) as { ok: boolean; error?: { code: string; message: string } | null } };
    },
    close,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// A. Whitelist single source of truth & pure guards
// ─────────────────────────────────────────────────────────────────────────────

describe("A. REGISTERED_AI_TASK_KINDS whitelist & pure guards", () => {
  it("exports frozen 4-kind whitelist matching real business handlers (judge, taste_distill, admission_judge, function_draft)", () => {
    const kinds = workerModule.REGISTERED_AI_TASK_KINDS;
    expect(Array.isArray(kinds)).toBe(true);
    expect(Object.isFrozen(kinds)).toBe(true);
    expect([...kinds].sort()).toEqual(["admission_judge", "function_draft", "judge", "taste_distill"]);
  });

  it("isRegisteredAiTaskKind is strict and fail-closed for non-strings, blanks and unknown kinds", () => {
    const isReg = workerModule.isRegisteredAiTaskKind;
    expect(typeof isReg).toBe("function");
    for (const okKind of ["judge", "taste_distill", "admission_judge", "function_draft"]) {
      expect(isReg(okKind)).toBe(true);
    }
    for (const bad of [
      "folder_ingest_fake_test",
      "knowledge_bootstrap",
      "memory_consolidate",
      "",
      " judge ",
      "JUDGE",
      null,
      undefined,
      42,
      true,
      {},
      ["judge"],
    ]) {
      expect(isReg(bad)).toBe(false);
    }
  });

  it("assertRegisteredAiTaskKind throws Error carrying code=AI_TASK_KIND_UNREGISTERED", () => {
    const assertFn = workerModule.assertRegisteredAiTaskKind;
    expect(typeof assertFn).toBe("function");
    for (const okKind of ["judge", "taste_distill", "admission_judge", "function_draft"]) {
      expect(() => assertFn(okKind)).not.toThrow();
    }
    for (const bad of ["folder_ingest_fake_test", "", null, 123]) {
      let caught: unknown;
      try {
        assertFn(bad);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      expect((caught as { code?: string }).code).toBe("AI_TASK_KIND_UNREGISTERED");
      expect((caught as Error).message).toContain("AI_TASK_KIND_UNREGISTERED");
    }
  });

  it("worker resolveHandler no longer falls back to generic judge for unknown kinds", () => {
    const q = bootQueue();
    const mock = createMockLlm(() => JUDGE_NONE_JSON);
    const customHandler: AiTaskHandler = {
      kind: "custom_local_probe",
      preferredModelKinds: () => ["review"],
      buildPrompt: () => ({ system: "s", prompt: "p", maxTokens: 100 }),
      parseAndValidate: () => ({ ok: true, data: {} }),
      commitResult: () => ({ ok: true }),
    };
    const worker = new AiTaskWorker({
      engine: q.engine,
      llm: mock.llm,
      outbox: q.outbox,
      agentDefaultModel: mock.defaultModel,
      handlers: [customHandler],
    });
    cleanups.push(() => worker.dispose());

    const resolve = (k: string): AiTaskHandler =>
      (worker as unknown as { resolveHandler(kind: string): AiTaskHandler }).resolveHandler(k);

    for (const builtin of ["judge", "taste_distill", "admission_judge", "function_draft"]) {
      expect(resolve(builtin).kind).toBe(builtin);
    }
    expect(resolve("custom_local_probe").kind).toBe("custom_local_probe");

    let caught: unknown;
    try {
      resolve("folder_ingest_fake_test");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as { code?: string }).code).toBe("AI_TASK_KIND_UNREGISTERED");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// B. Internal worker fail-closed on pre-existing unknown-kind DB rows
// ─────────────────────────────────────────────────────────────────────────────

describe("B. Worker consumption path fail-closed (never fake judge -> done)", () => {
  it("direct-SQL unknown kind row is parked with kind_unregistered, never done, and zero LLM calls", async () => {
    const q = bootQueue();
    // Simulate legacy/bypass row directly in DB (SEC-T10 style). Mock LLM would happily
    // return a valid judge verdict IF the buggy generic-judge fallback invoked it.
    const taskId = insertRawQueuedTask(q.controlDb, "folder_ingest_fake_test");
    const mock = createMockLlm(() =>
      JSON.stringify({ action: "NEW", kind: "lesson", scopeId: "通用经验", title: "假完成", body: "不应生成", rationale: "x" }),
    );
    const worker = new AiTaskWorker({
      engine: q.engine,
      llm: mock.llm,
      outbox: q.outbox,
      agentDefaultModel: mock.defaultModel,
    });
    cleanups.push(() => worker.dispose());

    const outcome = await worker.tick();
    await worker.waitForIdle();
    // Extra tick to ensure nothing later resurrects or flips status.
    await worker.tick();

    expect(outcome.status).not.toBe("done");
    expect(mock.requests.length, "unknown kind must NEVER invoke llm.stream").toBe(0);

    const row = rowOf(q.controlDb, taskId);
    expect(row.status).toBe("parked");
    expect(row.status).not.toBe("done");
    expect(row.park_reason).toBe("kind_unregistered");
    expect(row.finished_at).toBeNull();
    expect(countOpenPending(q.controlDb, taskId, "kind_unregistered")).toBeGreaterThanOrEqual(1);
  });

  it("unknown backlog row does not starve or pollute healthy judge tasks sharing the queue", async () => {
    const q = bootQueue();
    const badId = insertRawQueuedTask(q.controlDb, "folder_ingest_fake_test");
    const goodIds = [
      enqueueTask(q.engine, "judge", { summary: "正常任务甲" }),
      enqueueTask(q.engine, "judge", { summary: "正常任务乙" }),
    ];
    const mock = createMockLlm(() => JUDGE_NONE_JSON);
    const worker = new AiTaskWorker({
      engine: q.engine,
      llm: mock.llm,
      outbox: q.outbox,
      agentDefaultModel: mock.defaultModel,
      concurrency: 2,
    });
    cleanups.push(() => worker.dispose());

    await worker.tick();
    await worker.waitForIdle();

    expect(rowOf(q.controlDb, badId).status).toBe("parked");
    expect(rowOf(q.controlDb, badId).park_reason).toBe("kind_unregistered");
    for (const id of goodIds) {
      expect(rowOf(q.controlDb, id).status).toBe("done");
    }
    // Exactly the two healthy tasks reached the LLM (proves unknown row never called LLM).
    expect(mock.requests.length).toBe(2);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// C. HTTP POST /evolution/tasks/enqueue whitelist (real loopback HTTP)
// ─────────────────────────────────────────────────────────────────────────────

describe("C. HTTP enqueue route whitelist (400 + 0 new sf_ai_tasks rows)", () => {
  it("rejects kind='folder_ingest_fake_test' with HTTP 400 and AI_TASK_KIND_UNREGISTERED, adding 0 rows", async () => {
    const q = bootQueue();
    const httpSrv = await startEnqueueHttpServer(q.engine, q.outbox);
    cleanups.push(httpSrv.close);

    const before = countTasks(q.controlDb);
    const res = await httpSrv.postEnqueue({ kind: "folder_ingest_fake_test", payload: { probe: 1 } });
    expect(res.status).toBe(400);
    expect(res.json.ok).toBe(false);
    expect(res.json.error?.code).toBe("AI_TASK_KIND_UNREGISTERED");
    expect(countTasks(q.controlDb)).toBe(before);

    const doneCount = Number(
      (q.controlDb.prepare("SELECT count(*) AS n FROM sf_ai_tasks WHERE status = 'done'").get() as { n: number }).n,
    );
    expect(doneCount).toBe(0);
  });

  it("rejects non-string, empty and other unregistered kinds with 400, while allowing owner-only guard and valid kinds", async () => {
    const q = bootQueue();
    const httpSrv = await startEnqueueHttpServer(q.engine, q.outbox);
    cleanups.push(httpSrv.close);

    const before = countTasks(q.controlDb);
    for (const badKind of ["knowledge_bootstrap", "nonexistent_kind", "", "folder_ingest_fake_test", 123, null]) {
      const res = await httpSrv.postEnqueue({ kind: badKind });
      expect(res.status, `kind=${String(badKind)} must be 400`).toBe(400);
      expect(res.json.error?.code).toBe("AI_TASK_KIND_UNREGISTERED");
    }
    expect(countTasks(q.controlDb)).toBe(before);

    // Non-owner cannot enqueue even a whitelisted kind.
    const nonOwner = await httpSrv.postEnqueue({ kind: "judge" }, { owner: false });
    expect(nonOwner.status).toBe(403);
    expect(countTasks(q.controlDb)).toBe(before);

    // Whitelisted kinds (and omitted kind defaulting to judge) still enqueue with 201.
    for (const okBody of [{ kind: "judge" }, {}, { kind: "function_draft", payload: { functionId: "fn_probe" } }]) {
      const res = await httpSrv.postEnqueue(okBody);
      expect(res.status).toBe(201);
      expect(res.json.ok).toBe(true);
    }
    expect(countTasks(q.controlDb)).toBe(before + 3);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// D. .sql.draft schema upgrade, crash lease recovery & max-3 attempts
// ─────────────────────────────────────────────────────────────────────────────

describe("D. .sql.draft migration & crash lease recovery (attempts + lease_expires_at)", () => {
  it("applies cleanly after ALL official control/*.sql on a fresh temp .sqlite and upgrades non-empty table", () => {
    const dir = tempDir("raw-sqlite");
    const sqlitePath = join(dir, "control.sqlite");
    const db = new DatabaseSync(sqlitePath);
    try {
      const files = readdirSync(CONTROL_MIGRATIONS_DIR)
        .filter((f) => f.endsWith(".sql"))
        .sort();
      expect(files.length).toBeGreaterThan(10);
      for (const file of files) {
        db.exec(readFileSync(join(CONTROL_MIGRATIONS_DIR, file), "utf8"));
      }

      // Seed a legacy row BEFORE the draft upgrade to verify data preservation.
      const legacyId = nextId("aiTask");
      const now = nowIso();
      db.prepare(
        `INSERT INTO sf_ai_tasks (task_id, kind, scope, payload_json, status, estimate_units, result_json, finished_at, created_at, updated_at)
         VALUES (?, 'judge', 'global', '{}', 'done', 1, '{}', ?, ?, ?)`,
      ).run(legacyId, now, now, now);

      applyQueueDraftSql(db);

      const cols = db.prepare("PRAGMA table_info(sf_ai_tasks)").all() as Array<Record<string, unknown>>;
      const attemptsCol = cols.find((c) => c.name === "attempts");
      const leaseCol = cols.find((c) => c.name === "lease_expires_at");
      expect(attemptsCol).toBeDefined();
      expect(Number(attemptsCol!.notnull)).toBe(1);
      expect(String(attemptsCol!.dflt_value)).toBe("0");
      expect(leaseCol).toBeDefined();

      const idx = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?")
        .get("idx_sf_ai_tasks_status_lease");
      expect(idx).toBeDefined();

      const readTask = db.prepare("SELECT attempts, lease_expires_at, status FROM sf_ai_tasks WHERE task_id = ?");
      const preserved = readTask.get(legacyId) as Record<string, unknown>;
      expect(Number(preserved.attempts)).toBe(0);
      expect(preserved.lease_expires_at).toBeNull();
      expect(preserved.status).toBe("done");

      // SQL must compile; only the target column's CHECK at execution counts as a refusal.
      const badAttempts = db.prepare("UPDATE sf_ai_tasks SET attempts = -1 WHERE task_id = ?");
      expect(() => badAttempts.run(legacyId)).toThrow(/CHECK constraint failed:\s*attempts\s*>=\s*0\b/);
      expect(readTask.get(legacyId)).toEqual(preserved);
      const badLease = db.prepare("UPDATE sf_ai_tasks SET lease_expires_at = 'not-a-date' WHERE task_id = ?");
      expect(() => badLease.run(legacyId)).toThrow(/CHECK constraint failed:\s*lease_expires_at IS NULL\s+OR lease_expires_at GLOB\b/);
      expect(readTask.get(legacyId)).toEqual(preserved);

      const fkViolations = db.prepare("PRAGMA foreign_key_check").all();
      expect(fkViolations).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("idempotent backlog sweep parks queued unknown kinds on worker startup with kind_unregistered (no duplicate pending)", () => {
    const q = bootQueue();
    const bad1 = insertRawQueuedTask(q.controlDb, "folder_ingest_fake_test");
    const bad2 = insertRawQueuedTask(q.controlDb, "unknown_backlog_beta");
    const good = insertRawQueuedTask(q.controlDb, "judge");

    const mock = createMockLlm(() => JUDGE_NONE_JSON);
    const worker = new AiTaskWorker({
      engine: q.engine,
      llm: mock.llm,
      outbox: q.outbox,
      agentDefaultModel: mock.defaultModel,
    });
    cleanups.push(() => worker.dispose());

    // Worker startup (startPolling) performs synchronous maintenance before first interval.
    const stopPolling = worker.startPolling(60_000);

    for (const id of [bad1, bad2]) {
      expect(rowOf(q.controlDb, id).status).toBe("parked");
      expect(rowOf(q.controlDb, id).park_reason).toBe("kind_unregistered");
      expect(countOpenPending(q.controlDb, id, "kind_unregistered")).toBe(1);
    }
    expect(rowOf(q.controlDb, good).status).toBe("queued");
    expect(mock.requests.length).toBe(0);

    // Re-running sweep is a no-op and never duplicates pending diagnostics.
    worker.sweepUnregisteredBacklog();
    worker.sweepUnregisteredBacklog();
    expect(countOpenPending(q.controlDb, bad1, "kind_unregistered")).toBe(1);
    expect(countOpenPending(q.controlDb, bad2, "kind_unregistered")).toBe(1);
    stopPolling();
  });

  it("reclaims expired running leases to queued with attempts+1 and parks at 3rd reclaim, leaving fresh leases untouched", async () => {
    const q = bootQueue();
    const taskId = enqueueTask(q.engine, "judge", { summary: "崩溃租约恢复探针" });
    // Fresh unexpired running row that must NOT be reclaimed.
    const freshRunningId = enqueueTask(q.engine, "judge", { summary: "健康在跑任务" });
    const freshLease = q.engine.leaseNextAiTask();
    expect(freshLease.ok && freshLease.data.leased?.taskId === taskId).toBe(true);
    const secondLease = q.engine.leaseNextAiTask();
    expect(secondLease.ok && secondLease.data.leased?.taskId === freshRunningId).toBe(true);

    const futureIso = new Date(Date.now() + 60_000).toISOString();
    q.controlDb.prepare("UPDATE sf_ai_tasks SET lease_expires_at = ? WHERE task_id = ?").run(futureIso, freshRunningId);
    q.controlDb
      .prepare("UPDATE sf_ai_tasks SET lease_expires_at = ? WHERE task_id = ?")
      .run(new Date(Date.now() - 5_000).toISOString(), taskId);

    const mock = createMockLlm(() => JUDGE_NONE_JSON);
    const worker = new AiTaskWorker({
      engine: q.engine,
      llm: mock.llm,
      outbox: q.outbox,
      agentDefaultModel: mock.defaultModel,
    });
    cleanups.push(() => worker.dispose());

    // Reclaim 1: attempts 0 -> 1, back to queued, lease cleared, fresh running untouched.
    const r1 = worker.recoverExpiredLeases();
    expect(r1.reclaimed).toBe(1);
    expect(r1.parked).toBe(0);
    let row = rowOf(q.controlDb, taskId);
    expect(row.status).toBe("queued");
    expect(Number(row.attempts)).toBe(1);
    expect(row.lease_expires_at).toBeNull();
    expect(rowOf(q.controlDb, freshRunningId).status).toBe("running");
    expect(Number(rowOf(q.controlDb, freshRunningId).attempts)).toBe(0);

    // Simulate two more crash-lease cycles on the SAME task (attempts 1->2 queued, then 2->3 parked).
    const l2 = q.engine.leaseNextAiTask();
    expect(l2.ok && l2.data.leased?.taskId === taskId).toBe(true);
    q.controlDb
      .prepare("UPDATE sf_ai_tasks SET lease_expires_at = ? WHERE task_id = ?")
      .run(new Date(Date.now() - 5_000).toISOString(), taskId);
    const r2 = worker.recoverExpiredLeases();
    expect(r2.reclaimed).toBe(1);
    row = rowOf(q.controlDb, taskId);
    expect(row.status).toBe("queued");
    expect(Number(row.attempts)).toBe(2);

    const l3 = q.engine.leaseNextAiTask();
    expect(l3.ok && l3.data.leased?.taskId === taskId).toBe(true);
    q.controlDb
      .prepare("UPDATE sf_ai_tasks SET lease_expires_at = ? WHERE task_id = ?")
      .run(new Date(Date.now() - 5_000).toISOString(), taskId);
    const r3 = worker.recoverExpiredLeases();
    expect(r3.parked).toBe(1);
    row = rowOf(q.controlDb, taskId);
    expect(row.status).toBe("parked");
    expect(Number(row.attempts)).toBe(3);
    expect(String(row.park_reason ?? "").length).toBeGreaterThan(0);
    expect(countOpenPending(q.controlDb, taskId)).toBeGreaterThanOrEqual(1);

    // A subsequent worker tick must never lease the attempts-exhausted parked task.
    await worker.tick();
    expect(rowOf(q.controlDb, taskId).status).toBe("parked");
  });

  it("worker stamps lease_expires_at on running leases and clears them on settle", async () => {
    const q = bootQueue();
    const taskId = enqueueTask(q.engine, "judge", { summary: "租约时间戳写入探针" });
    let seenLeaseDuringStream: string | null = null;
    const mock = createMockLlm(() => {
      const r = rowOf(q.controlDb, taskId);
      seenLeaseDuringStream = r.lease_expires_at === null ? null : String(r.lease_expires_at);
      return JUDGE_NONE_JSON;
    });
    const worker = new AiTaskWorker({
      engine: q.engine,
      llm: mock.llm,
      outbox: q.outbox,
      agentDefaultModel: mock.defaultModel,
      leaseTtlMs: 60_000,
    });
    cleanups.push(() => worker.dispose());

    const out = await worker.tick();
    expect(out.status).toBe("done");
    expect(seenLeaseDuringStream).not.toBeNull();
    expect(String(seenLeaseDuringStream)).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    const after = rowOf(q.controlDb, taskId);
    expect(after.status).toBe("done");
    expect(after.lease_expires_at).toBeNull();
  });

  it("works safely on a database WITHOUT the draft migration yet (graceful pre-migration fallback)", async () => {
    const q = bootQueue({ applyDraft: false });
    const badId = insertRawQueuedTask(q.controlDb, "folder_ingest_fake_test");
    const goodId = enqueueTask(q.engine, "judge", { summary: "未迁移库正常任务" });
    const mock = createMockLlm(() => JUDGE_NONE_JSON);
    const worker = new AiTaskWorker({
      engine: q.engine,
      llm: mock.llm,
      outbox: q.outbox,
      agentDefaultModel: mock.defaultModel,
    });
    cleanups.push(() => worker.dispose());

    await worker.tick();
    await worker.waitForIdle();

    expect(rowOf(q.controlDb, badId).status).toBe("parked");
    expect(rowOf(q.controlDb, badId).park_reason).toBe("kind_unregistered");
    expect(rowOf(q.controlDb, goodId).status).toBe("done");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// E. function_draft maxTokens=4096, proposed-only, and parked root causes
// ─────────────────────────────────────────────────────────────────────────────

function createDraftFixtureFunction(engine: SuperfishEngine): { functionId: string; liveRevisionId: string } {
  const created = engine.createFunction(
    {
      slug: `qa-draft-${Date.now()}`,
      name: "发布验收职能",
      summary: "发布前校验构建与数据完整性",
      body: "# 原始职能正文\n\n发布前必须核对构建产物并保留记录。",
      status: "published",
    },
    "owner",
  );
  expect(created.ok, `createFunction failed: ${created.ok ? "" : created.message}`).toBe(true);
  if (!created.ok) throw new Error("createFunction failed");
  const detail = engine.getFunctionDetail(created.data.functionId);
  expect(detail.ok).toBe(true);
  if (!detail.ok) throw new Error("getFunctionDetail failed");
  return {
    functionId: created.data.functionId,
    liveRevisionId: String(detail.data.currentRevisionId ?? ""),
  };
}

const VALID_DRAFT_JSON = JSON.stringify({
  body: "# 修订后的职能正文\n\n发布前必须核对构建产物指纹、执行双运行时回归并保留可核查记录，任何一项失败都不得切换。",
  covers: ["发布验收", "回归核查"],
  doesNotCover: ["直接修改生产数据"],
  steps: [
    {
      title: "核对构建产物",
      instruction: "逐项检查构建时间戳与产物清单是否齐全。",
      acceptance: "产物清单完整且无缺失项",
      evidenceRequired: true,
    },
  ],
  whyChange: "补齐产物核查步骤",
  rootCause: "旧版步骤描述较粗，缺少可核查验收口径",
  prediction: {
    expectedImpact: "减少漏检导致的发布回滚",
    metrics: ["发布前核查覆盖率"],
  },
});

describe("E. function_draft & JSON robustness root-cause fixes", () => {
  it("function_draft passes maxTokens=4096 to llm.stream, yields proposed revision and NEVER auto-publishes", async () => {
    const q = bootQueue();
    const fn = createDraftFixtureFunction(q.engine);
    const taskId = enqueueTask(q.engine, "function_draft", {
      functionId: fn.functionId,
      whyChange: "吸收近期验收经验",
      proposalKind: "improve",
    });
    const mock = createMockLlm(() => VALID_DRAFT_JSON);
    const worker = new AiTaskWorker({
      engine: q.engine,
      llm: mock.llm,
      outbox: q.outbox,
      agentDefaultModel: mock.defaultModel,
    });
    cleanups.push(() => worker.dispose());

    const out = await worker.tick();
    expect(out.status, `tick outcome: ${JSON.stringify(out)}`).toBe("done");
    expect(out.action).toBe("FUNCTION_DRAFT_PROPOSED");
    expect(out.proposalId).toBeTruthy();
    expect(mock.requests.length).toBe(1);
    expect(mock.requests[0]!.maxTokens).toBe(4096);

    const taskRow = rowOf(q.controlDb, taskId);
    expect(taskRow.status).toBe("done");

    const detail = q.engine.getFunctionDetail(fn.functionId);
    expect(detail.ok).toBe(true);
    if (!detail.ok) return;
    // Red line: live revision & function status never change without human publish.
    expect(String(detail.data.currentRevisionId ?? "")).toBe(fn.liveRevisionId);
    expect(detail.data.status).toBe("published");
    const proposedRev = detail.data.revisions.find((r) => r.revisionId === out.proposalId);
    expect(proposedRev).toBeDefined();
    expect(proposedRev!.status).toBe("proposed");
    expect(proposedRev!.publishedAt ?? null).toBeNull();
  });

  it("function_draft survives prose + non-JSON leading fence + JSON fence + braces inside body strings", async () => {
    const q = bootQueue();
    const fn = createDraftFixtureFunction(q.engine);
    const taskId = enqueueTask(q.engine, "function_draft", {
      functionId: fn.functionId,
      whyChange: "测试混合 Markdown 包装容错",
    });
    const innerObj = JSON.parse(VALID_DRAFT_JSON) as Record<string, unknown>;
    innerObj.body = `${String(innerObj.body)}\n\n模板示例：使用 {functionName} 与 {steps[0]} 占位符。`;
    const mixedOutput = [
      "下面先给出校验命令示例，再给出修订草案 JSON：",
      "```bash",
      "node scripts/build.mjs",
      "```",
      "以上是预检命令，以下是正式修订草案：",
      "```json",
      JSON.stringify(innerObj),
      "```",
      "请审阅以上草案。",
    ].join("\n\n");
    const mock = createMockLlm(() => mixedOutput);
    const worker = new AiTaskWorker({
      engine: q.engine,
      llm: mock.llm,
      outbox: q.outbox,
      agentDefaultModel: mock.defaultModel,
    });
    cleanups.push(() => worker.dispose());

    const out = await worker.tick();
    expect(out.status, `mixed-format function_draft should not false-park: ${JSON.stringify(out)}`).toBe("done");
    expect(rowOf(q.controlDb, taskId).status).toBe("done");
    const detail = q.engine.getFunctionDetail(fn.functionId);
    expect(detail.ok).toBe(true);
    if (detail.ok) {
      expect(String(detail.data.currentRevisionId ?? "")).toBe(fn.liveRevisionId);
      const rev = detail.data.revisions.find((r) => r.revisionId === out.proposalId);
      expect(rev?.status).toBe("proposed");
    }
  });

  it("function_draft still honestly parks on real max-tokens truncation (no finish-error swallowing)", async () => {
    const q = bootQueue();
    const fn = createDraftFixtureFunction(q.engine);
    const taskId = enqueueTask(q.engine, "function_draft", { functionId: fn.functionId });
    const mock = createMockLlm(() => '{"body":"# 半截正文被截断', { finishKind: "max-tokens" });
    const worker = new AiTaskWorker({
      engine: q.engine,
      llm: mock.llm,
      outbox: q.outbox,
      agentDefaultModel: mock.defaultModel,
    });
    cleanups.push(() => worker.dispose());

    const out = await worker.tick();
    expect(out.status).toBe("parked");
    expect(out.reason).toBe("llm_max_tokens");
    expect(rowOf(q.controlDb, taskId).status).toBe("parked");
    expect(rowOf(q.controlDb, taskId).park_reason).toBe("llm_max_tokens");
  });

  it("judge / taste_distill tolerate prose-wrapped JSON via extractJsonObject fallback but still park pure garbage", async () => {
    const q = bootQueue();
    const t1 = enqueueTask(q.engine, "taste_distill", { summary: "偏好提炼包装测试" });
    const t2 = enqueueTask(q.engine, "judge", { summary: "垃圾输出诚实 park 测试" });
    let call = 0;
    const mock = createMockLlm(() => {
      call += 1;
      if (call === 1) {
        return `分析结论如下（纯文本 JSON）：\n${JSON.stringify({ action: "NONE", rationale: "属于偶发措辞微调" })}\n以上供审阅。`;
      }
      return "完全不是 JSON 的模型胡言乱语";
    });
    const worker = new AiTaskWorker({
      engine: q.engine,
      llm: mock.llm,
      outbox: q.outbox,
      agentDefaultModel: mock.defaultModel,
      concurrency: 1,
    });
    cleanups.push(() => worker.dispose());

    await worker.tick();
    await worker.tick();
    await worker.waitForIdle();

    expect(rowOf(q.controlDb, t1).status, "prose-wrapped valid judge JSON must not false-park").toBe("done");
    expect(rowOf(q.controlDb, t2).status).toBe("parked");
    expect(rowOf(q.controlDb, t2).park_reason).toBe("invalid_judge_output");
  });

  it("extractJsonObject and parseAdmissionJudgeVerdict handle multi-fence and braces-in-string inputs", () => {
    const text = [
      "前置说明 ```text\nnot json\n``` 中段",
      "```json",
      '{"action":"adopt","reason":"依据 {evidence} 充分","confidence":88}',
      "```",
    ].join("\n");
    const extracted = extractJsonObject(text);
    expect(extracted).not.toBeNull();
    expect(extracted!.action).toBe("adopt");
    const verdict = parseAdmissionJudgeVerdict(text);
    expect(verdict.ok).toBe(true);
    if (verdict.ok) {
      expect(verdict.data.action).toBe("adopt");
      expect(verdict.data.confidence).toBe(88);
    }
    expect(extractJsonObject("纯文本没有对象")).toBeNull();
    expect(extractJsonObject("{未闭合且无完整对象")).toBeNull();
    expect(extractJsonObject('{"a":1} 后随 {broken')).toEqual({ a: 1 });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// F. Configurable concurrency pool, pendingWake catch-up <100ms, slot safety
// ─────────────────────────────────────────────────────────────────────────────

describe("F. AiTaskWorker concurrency pool & non-losing wake-up", () => {
  it("defaults concurrency to 3 and clamps constructor input into 1..16", () => {
    const q = bootQueue();
    const mock = createMockLlm(() => JUDGE_NONE_JSON);
    const make = (concurrency?: number): AiTaskWorker =>
      new AiTaskWorker({
        engine: q.engine,
        llm: mock.llm,
        outbox: q.outbox,
        agentDefaultModel: mock.defaultModel,
        ...(concurrency !== undefined ? { concurrency } : {}),
      });

    const wDefault = make();
    const wZero = make(0);
    const wFive = make(5);
    const wHuge = make(99);
    cleanups.push(() => {
      wDefault.dispose();
      wZero.dispose();
      wFive.dispose();
      wHuge.dispose();
    });

    expect(wDefault.concurrency).toBe(3);
    expect(wZero.concurrency).toBe(1);
    expect(wFive.concurrency).toBe(5);
    expect(wHuge.concurrency).toBe(16);
  });

  it("runs 5 slow tasks with at most concurrency=3 simultaneously (reaches 3, never exceeds, all 5 complete)", async () => {
    const q = bootQueue();
    const ids = Array.from({ length: 5 }, (_, i) => enqueueTask(q.engine, "judge", { summary: `慢任务 ${i + 1}` }));
    const mock = createMockLlm(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 70));
      return JUDGE_NONE_JSON;
    });
    const activeCounter = attachConcurrencyCounters(mock);
    const worker = new AiTaskWorker({
      engine: q.engine,
      llm: mock.llm,
      outbox: q.outbox,
      agentDefaultModel: mock.defaultModel,
      concurrency: 3,
    });
    cleanups.push(() => worker.dispose());

    void worker.tick();
    // Extra busy-time ticks must not over-lease beyond concurrency.
    void worker.tick();
    void worker.tick();

    await waitForCondition(() => activeCounter.currentActive() === 3, 1_500);
    expect(activeCounter.maxActive()).toBe(3);

    await worker.waitForIdle();
    expect(activeCounter.currentActive()).toBe(0);
    expect(activeCounter.maxActive()).toBeLessThanOrEqual(3);
    expect(worker.runningCount).toBe(0);
    expect(mock.requests.length).toBe(5);
    for (const id of ids) {
      expect(rowOf(q.controlDb, id).status).toBe("done");
    }
  });

  it("full-pool tick sets pendingWake and dispatches queued tail within 100ms of a slot freeing (no lost wake)", async () => {
    const q = bootQueue();
    const ids = Array.from({ length: 4 }, (_, i) => enqueueTask(q.engine, "judge", { summary: `门控任务 ${i + 1}` }));

    const gates: Array<() => void> = [];
    const startTimes: number[] = [];
    const requests: DshLlmGenerateOptions[] = [];
    let autoRelease = false;

    const llm: DshLlmRuntimeLike = {
      stream(req: DshLlmGenerateOptions): AsyncIterable<DshLlmStreamChunk> {
        requests.push(req);
        startTimes.push(performance.now());
        const idx = startTimes.length;
        let releaseFn!: () => void;
        const gate = new Promise<void>((resolve) => {
          releaseFn = resolve;
        });
        gates[idx] = releaseFn;
        if (autoRelease) releaseFn();
        return (async function* gen(): AsyncGenerator<DshLlmStreamChunk> {
          await gate;
          yield { type: "text-delta", delta: JUDGE_NONE_JSON };
          yield { type: "finish", reason: { kind: "stop" } };
        })();
      },
    };

    const worker = new AiTaskWorker({
      engine: q.engine,
      llm,
      outbox: q.outbox,
      agentDefaultModel: { currentSelection: () => ({ provider: "mock-provider", model: "mock-model-v1" }) },
      concurrency: 2,
    });
    cleanups.push(() => worker.dispose());

    void worker.tick();
    await waitForCondition(() => startTimes.length === 2, 1_000);
    expect(startTimes.length).toBe(2);

    // Pool is full: extra ticks must set pendingWake instead of dropping wake or over-leasing.
    await worker.tick();
    expect(worker.hasPendingWake).toBe(true);
    expect(startTimes.length).toBe(2);

    // Release slot #1 and measure how quickly task #3 starts (without any polling timer running).
    const releaseAt = performance.now();
    gates[1]!();
    await waitForCondition(() => startTimes.length >= 3, 2_000);
    const dispatchLatencyMs = startTimes[2]! - releaseAt;
    expect(dispatchLatencyMs, `tail dispatch latency ${dispatchLatencyMs.toFixed(1)}ms must be < 100ms`).toBeLessThan(100);

    // Drain the remaining gates and verify no task was lost and no slot leaked.
    autoRelease = true;
    for (const g of gates) g?.();
    const releaseInterval = setInterval(() => {
      for (const g of gates) g?.();
    }, 10);
    cleanups.push(() => clearInterval(releaseInterval));

    await Promise.race([
      worker.waitForIdle(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("waitForIdle timeout draining 4 tasks")), 4_000)),
    ]);

    expect(requests.length).toBe(4);
    expect(worker.runningCount).toBe(0);
    for (const id of ids) {
      expect(rowOf(q.controlDb, id).status).toBe("done");
    }
  });

  it("schedule_ai_task outbox effect wakes pool when subscribed and never drops tail on busy completion", async () => {
    const q = bootQueue();
    let active = 0;
    let peak = 0;
    const mock = createMockLlm(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
      active -= 1;
      return JUDGE_NONE_JSON;
    });
    const worker = new AiTaskWorker({
      engine: q.engine,
      llm: mock.llm,
      outbox: q.outbox,
      agentDefaultModel: mock.defaultModel,
      concurrency: 2,
      subscribeOutbox: true,
    });
    cleanups.push(() => worker.dispose());

    const ids: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      const enq = q.engine.enqueueAiTask({
        kind: "judge",
        scope: "global",
        payload: { summary: `outbox 唤醒 ${i + 1}` },
        estimateUnits: 1,
      });
      expect(enq.ok).toBe(true);
      ids.push(enq.data.taskId);
      // Flush through outbox so `schedule_ai_task` handlers fire just like host/index.ts wiring.
      await q.outbox.flush(enq.effects);
    }

    await Promise.race([
      (async () => {
        await waitForCondition(
          () => ids.every((id) => String(rowOf(q.controlDb, id).status) === "done"),
          4_000,
        );
        await worker.waitForIdle();
      })(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("outbox wake left tail tasks unfinished")), 4_500)),
    ]);

    expect(peak).toBeLessThanOrEqual(2);
    expect(peak).toBe(2);
    expect(mock.requests.length).toBe(6);
    for (const id of ids) {
      expect(rowOf(q.controlDb, id).status).toBe("done");
    }
  });

  it("slot count never leaks and main loop survives unexpected handler exceptions", async () => {
    const q = bootQueue();
    const throwingHandler: AiTaskHandler = {
      kind: "local_throwing_probe",
      preferredModelKinds: () => ["review"],
      buildPrompt: () => ({ system: "s", prompt: "p", maxTokens: 100 }),
      parseAndValidate: () => ({ ok: true, data: {} }),
      commitResult: () => {
        throw new Error("simulated handler commit crash");
      },
    };
    const mock = createMockLlm(() => JUDGE_NONE_JSON);
    const worker = new AiTaskWorker({
      engine: q.engine,
      llm: mock.llm,
      outbox: q.outbox,
      agentDefaultModel: mock.defaultModel,
      concurrency: 2,
      handlers: [throwingHandler],
    });
    cleanups.push(() => worker.dispose());

    const bad1 = insertRawQueuedTask(q.controlDb, "local_throwing_probe");
    const bad2 = insertRawQueuedTask(q.controlDb, "local_throwing_probe");
    const good = enqueueTask(q.engine, "judge", { summary: "异常后的正常任务" });

    await worker.tick();
    await worker.waitForIdle();

    expect(rowOf(q.controlDb, bad1).status).toBe("parked");
    expect(rowOf(q.controlDb, bad2).status).toBe("parked");
    expect(rowOf(q.controlDb, good).status).toBe("done");
    expect(worker.runningCount).toBe(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// G. Internal enqueue whitelist (thin wiring independent of engine.ts commit)
// ─────────────────────────────────────────────────────────────────────────────

describe("G. Internal enqueue fail-closed guard (works with or without engine.ts wiring commit)", () => {
  it("thin enqueue adapter using assertRegisteredAiTaskKind rejects unknown kind with 0 inserted rows", () => {
    const q = bootQueue();
    const thinEnqueue = (params: { kind: unknown; payload: Record<string, unknown> }) => {
      workerModule.assertRegisteredAiTaskKind(params.kind);
      return q.engine.enqueueAiTask({ kind: params.kind, scope: "global", payload: params.payload, estimateUnits: 1 });
    };

    const before = countTasks(q.controlDb);
    let caught: unknown;
    try {
      thinEnqueue({ kind: "folder_ingest_fake_test", payload: {} });
    } catch (err) {
      caught = err;
    }
    expect((caught as { code?: string } | undefined)?.code).toBe("AI_TASK_KIND_UNREGISTERED");
    expect(countTasks(q.controlDb)).toBe(before);

    const ok = thinEnqueue({ kind: "judge", payload: { summary: "薄装配合法入队" } });
    expect(ok.ok).toBe(true);
    expect(countTasks(q.controlDb)).toBe(before + 1);

    // When PM/local [local-wiring-do-not-merge] commit IS applied to engine.ts, engine.enqueueAiTask
    // itself also rejects unregistered kinds with AI_TASK_KIND_UNREGISTERED and 0 new rows.
    const direct = q.engine.enqueueAiTask({
      kind: "folder_ingest_fake_test",
      scope: "global",
      payload: {},
      estimateUnits: 1,
    });
    if (!direct.ok) {
      expect(direct.code).toBe("AI_TASK_KIND_UNREGISTERED");
      expect(countTasks(q.controlDb)).toBe(before + 1);
      console.log("[SEC-T10 wiring check] engine.enqueueAiTask local wiring present: rejected with AI_TASK_KIND_UNREGISTERED");
    } else {
      // Clean up row enqueued in business-only (pre-engine-wiring) state so test leaves nothing behind.
      q.controlDb.prepare("DELETE FROM sf_ai_tasks WHERE task_id = ?").run(direct.data.taskId);
      expect(countTasks(q.controlDb)).toBe(before + 1);
      console.log("[SEC-T10 wiring check] business-only tree (engine.ts wiring absent as expected): route + worker + thin guard verified");
    }
  });
});
